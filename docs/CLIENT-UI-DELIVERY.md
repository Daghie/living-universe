# Client UI delivery: changing the EVE client's own UI from the server

The server can add windows, Neocom buttons and decorations to the stock EVE client
without touching the client's files. At login it sends Python that the client runs, and
that Python builds UI from the client's own classes. LU Command, an RTS layer on the
client's star map, is the first LU UI built this way. Read this before adding or changing anything that draws in the client.

## Before you change client code

- **Python 2.7, ASCII bytes only.** The source travels inside an ASCII expression. Write any
  other character as an escape (`u'·'`). An escape can land in the file as the character
  itself, so check after each edit:
  `node -e "const b=require('fs').readFileSync(process.argv[1]); const i=b.findIndex(x=>x>127); console.log(i<0?'ascii':'non-ASCII at byte '+i)" <file>`
- **The login payload is capped at 256 KiB marshaled.** The cap is our own figure (nothing larger
  was tried on the client) and covers the whole expression, stock part included: a staff login
  carries the stock Server Health window, about 43 KB. A module that does not fit inline goes as
  its bootstrap only and the client fetches its source after login (step 3), logged as
  `[ClientDelivery] <id> source fetched after login`. Only a module whose bootstrap alone does
  not fit is dropped, with `[ClientDelivery] <id> not sent`, and its Neocom buttons vanish.
  From b28 a module whose deflated source is over 64 KiB (`INLINE_SOURCE_LIMIT_BYTES`; LU Command is
  about 130 KB as sent, budget in `luCommandPageSplit.test.js`) goes this way for every role, so a player login is about 11 KB, not 228 KB.
  `server/tests/clientLoginDeliveryHandshake.test.js` composes the real handshake for a player
  and a staff account with every registered module and fails on either.
- **The login payload has a 240 KiB budget** (`LOGIN_BUDGET_BYTES`), so the next module has room.
  A login over it still goes, with one `[ClientDelivery] login payload <n> bytes is over its
  245760-byte budget` WARN per server process, and the handshake test fails past it. On
  2026-11-17 (b27) a player login was about 228 KB (LU Command inline; since b28 about 11 KB) and a staff login about
  54 KB (LU Command fetched after login).
- **Reload client Python with gridcheck's `lu_reload`** (`lu_reload` and the `client_*` tools belong to gridcheck, outside this repository), without logging in again;
  `check: true` only compiles. The reload closes the module's windows, so reopen in the same
  call with `then`, for example `lu_controller.corp.go('operations')`.
  `client_events { frame: "lu-luCommand" }` says whether the code threw. A server change needs
  `restart { clients: true }`.
- **A client change is done once you have seen it in the running client** (`client_screenshot`,
  `client_ui`, `client_find`). The unit tests cover only the server side.
- Read [Mistakes already made](#mistakes-already-made) before adding a control or hooking the
  map.

Status: working. Checked on 2026-10-19 in the retail client, build 3396210, through
gridcheck's client tools. [How it was verified](#how-it-was-verified) lists what was
seen on screen and what was not.

## Where it came from

The method comes from an Activity SP handoff by another EveJS developer
(`activity-sp-0.4.0`, a launcher mod for stock EveJS 0.12.9). Its
`lib/loginDelivery.js`, `client/login.py` and `client/window.py` are the reference.
LU's spec for the same feature, [ACTIVITY-SP-SPEC.md](ACTIVITY-SP-SPEC.md), names the
seam but has no implementation. Gridcheck's client agent (`tools/gridcheck/bridge/client.js`)
uses the same seam to run test code in the client.

## How it works

The handshake already sends the client one Python expression to `eval`:
`buildTidiSignedFunc` in `server/src/network/tcp/handshake.js`. Stock EveJS uses it to
install the TiDi handler and portrait code. The client evaluates it as soon as the
handshake finishes, before character selection.

```mermaid
sequenceDiagram
  participant H as handshake.js
  participant D as clientDelivery
  participant C as EVE client
  participant S as module RPC service
  H->>D: compose(stock signedFunc)
  D-->>H: stock expression wrapped once per module
  H->>C: CryptoServerHandshake carries the expression
  C->>C: eval: stock code runs, then bootstrap.py starts a tasklet
  C->>C: wait for sm and session, then for a character
  C->>S: ClientReady(token, version, stage=bootstrap)
  C->>C: eval the module source, call install(sm, session, is_ready)
  C->>S: ClientReady(stage=installed)
  S-->>C: sendNotification("OnLuCommandOpen") when the player asks
```

1. `composeClientLoginDelivery` in `handshake.js` wraps the call site
   `[buildTidiSignedFunc(this.clientId), false]`. It looks for a delivery object under
   `globalThis[Symbol.for("lu.clientLoginDelivery.v1")]`. With none registered, or if
   composing throws, the stock login goes out unchanged. This is the only stock edit the delivery needs (LU Command itself adds `/lucommand` to `chatCommands.js` and its switches to the xeve schema).
2. `server/src/_secondary/clientDelivery/clientLoginDelivery.js` holds the registered
   modules. For each one it builds
   `(lambda _lu_result: (<run module>, _lu_result)[1])(<previous expression>)`, so the
   stock code runs first and its return value survives. The module's source travels
   deflated and base64-encoded beside the bootstrap. Without deflate, LU Command's 125 KB alone
   came to 230 KB. Each module carries its own copy of the bootstrap, deflated too since b27
   (about 3.5 KB rather than 10 KB). A module whose deflated source is over 64 KiB (`INLINE_SOURCE_LIMIT_BYTES`; LU Command always), or that would push the
   marshaled string past 256 KiB, goes without its source (`_lu_source64` empty). A module that
   fails to build, or whose bootstrap alone would not fit, is left out with a warning and the
   rest still go.
3. `bootstrap.py` runs in the client. It disposes any copy from an earlier login, waits for
   `sm` and `session`, and on every character change calls the module's `ClientReady` RPC
   with a token minted per server process. A client still running code from an earlier
   server process gets `STALE_CLIENT_CODE` and installs nothing. After the first
   acknowledgement it evaluates the module source and calls `install`, then acknowledges
   `installed`. It retries 6 times, 1.5 s apart. A module sent without its source asks
   `ClientReady` once more with stage `source`, checked against the same token and version, and
   the reply carries the deflated source. RPC replies are ordinary game packets (the client's
   MaxPacketSize is 10 MiB, `server/src/network/gameFrame.js`).
4. The module's RPC service records which sessions acknowledged `installed`. Only those
   are sent the notification that opens a window, so a chat command on an old client says
   to log in again instead of doing nothing.

Gridcheck patches the inside of `buildTidiSignedFunc` and LU wraps its call site, so both
can be installed together. Gridcheck's agent runs innermost.

## Adding a client module

Server side, in a `_secondary` service's `exec`:

```js
const delivery = getDefaultClientLoginDelivery({ log });
runtimeContext.serviceManager.register(service); // a BaseService with Handle_ClientReady
delivery.register({
  id: "luCommand",            // also the builtins key: _lu_client_module_<id>
  serviceName: "luCommand",   // the RPC service the bootstrap calls
  version: "0.1.0",
  readSource: () => fs.readFileSync(WINDOW_SOURCE, "utf8"), // read at each login
});
```

`Handle_ClientReady` must decode the JSON request and return
`delivery.acknowledge(id, request)`. Copy it from `luCommandService.js`.

`readSource` may join several files into one module; LU Command's `server.js` joins
`window.py` and `zoomView.py`. They share one namespace, and a function defined in a later
file can be called from `install`, which runs after the whole source has executed.

`readSource` may also depend on a setting read at each login. LU Corp v2 (`_secondary/luCorpUi/`; parked 24 Nov 2026: `luCorpUi/mode.js` `readMode` always answers `tokeiito`, so the paragraph below is the parked design)
sends a one-line `install` that does nothing while `luCorpUiMode` is `tokeiito`, and its window
with the mode as the first line otherwise. With `ours`, LU Command's `server.js` joins
`luCorpUi/client/luCommandCorpStandIn.py` in place of `corpWindow.py`: its `make_corp_window`
returns the four methods `window.py` calls, and `open()` calls LU Corp v2's controller through
`_lu_client_module_luCorpUi`. When that module has not loaded, it tells the player "LU Corp v2 has not
loaded yet" in the feed and scatters the `OnLuCorpUiOpen` client event, which the controller also listens for. A switch therefore applies at the next login, with no restart.

Client side, the module source must define:

```python
def install(sm, session, is_ready):
    # build classes, register notify events, maybe a Neocom button
    return controller  # any object with dispose()
```

`is_ready()` turns false when the character changes or a newer login replaces this copy.
Check it before acting on a notification.

Rules for the Python:

- Python 2.7. Keep the file ASCII; it travels as base64 inside an ASCII expression.
- Import client modules inside `install`, so the helpers above it can be tested with any
  Python.
- Talk to the server with `sm.RemoteSvc(name).Method(json_text)` and JSON replies. The
  server side decodes `args[0]`, which may arrive as a Buffer or a wstring object.
- Run anything that calls the server on its own tasklet (`uthread.new`). Click handlers,
  `GetMenu` and notify handlers run on tasklets the client does not let you block.
- Dispose everything in `dispose()`: notify registrations, the Neocom extension, open
  windows, and any stock class methods you wrapped.
- Never edit the client's files. `code.ccp` is read-only; [CLIENT-CODE.md](CLIENT-CODE.md)
  explains how to read it.

## Client classes known to work in build 3396210

Checked by running them in the client:

| Need | Class | Notes |
| --- | --- | --- |
| Window | `carbonui.control.window.Window` | Subclass, set `default_windowID`, `default_caption`, `default_scope = uiconst.SCOPE_INGAME`; open with `Cls.Open()`. |
| Layout | `Container`, `ContainerAutoSize`, `ScrollContainer`, `TabGroup` | `TabGroup(tabs=[(label, panel, None, id)])` shows one panel at a time. |
| Text | `eve.client.script.ui.control.eveLabel` `EveLabelSmall`, `EveLabelMedium` | Take `<color=0xAARRGGBB>`, `<b>`, `<br>`. |
| Buttons | `carbonui.control.button.Button` | `func`, `args`, `hint`. Set `.enabled` after construction. `density=carbonui.Density.COMPACT` gives a 24 px button; `variant` from `carbonui.button.const.ButtonVariant` is `PRIMARY`, `GHOST` or `NORMAL` (no danger variant: colour the label). |
| Number and text fields | `carbonui.control.singlelineedits.singleLineEditInteger.SingleLineEditInteger`, `singleLineEditText.SingleLineEditText` | Pass `OnReturn` (no arguments) and `OnFocusLost(edit)` at construction. `minValue`, `maxValue`, `setvalue`. |
| Drop-down | `carbonui.control.combo.Combo` | `options=[(label, value)]`, `select=value`, `callback(combo, label, value)`. `SelectItemByValue` does not call back. The open list is held as a weakref in `combo._comboDropDown`. |
| Slider | `carbonui.control.slider.Slider` | `minValue`, `maxValue`, `value`, `isInteger`. `callback(slider)` fires once on release or click; `on_dragging` fires while dragging. |
| Open the Corporation window | `uicore.cmd.OpenCorporationPanel()` | The stock window, where a CEO sets the tax rate. |
| Lines | `carbonui.primitives.vectorline.VectorLine` | `translationFrom`, `translationTo`, `colorFrom`, `colorTo`, `widthFrom`, `widthTo`, relative to the parent's top left. |
| Outlines | `carbonui.primitives.frame.Frame` | Negative `padding` draws outside the parent. |
| Right-click menu | `GetMenu(self)` on a `Container` subclass with `state=UI_NORMAL`, returning `carbonui.control.contextMenu.menuData.MenuData` | `AddEntry(text, func, subMenuData=...)`, `AddCaption`, `AddSeparator`. |
| Resize hook | `Container._OnSizeChange_NoBlock(self, width, height)` | Call the base first. `GetAbsoluteSize()` gives the size. |
| Feed message | `sm.GetService('logger').SayMessage(text, 'notify')` | Same line as mining yield messages. |
| Neocom button | `FixedButtonExtension`, `BtnDataNode`, `ButtonWindow` | Copy `install_neocom_button` from LU Command's `window.py`. |
| Window icons | `res:/ui/texture/windowicons/fleet.png`, `map.png`, `industry.png` | Check others with `blue.paths.exists(path)`. |
| UI icons | `eveicon.<name>.resolve(size)` | A texture path at 16 or 32 px for the client's own icon set, tinted by the `Sprite`'s `color`. LU Command uses `mining`, `hauling`, `fleet_support`, `combat`, `heal_first_aid`, `pause`, `house`, `attack`, `orbit`, `warp_to` and others (`ORDER_ICON` in `window.py`); check each path with `blue.paths.exists`. |
| Open the star map on a system | `eve.client.script.ui.shared.mapView.mapViewUtil.OpenMap(interestID=systemID)` | The solar system map (`OpenSolarSystemMap`) only shows the pilot's own system. The world map expands the selected system only in 3D and below a zoom distance of 250: centre with `camera.LookAtMarker(marker, animate=False)`, then `camera.SetZoomDistance(150)`. |
| Right-click entries on systems and celestials | Wrap `sm.GetService('menu').CelestialMenu` | Returns a list of old-style entries: `(label, func, args)`, `(label, [submenu])`, `None` for a separator. Star map system and celestial markers, the overview and space all build their menus here. |
| Markers inside a system on the map | Wrap `mapView.systemMapHandler.SystemMapHandler.LoadMarkers`; subclass `markers.mapMarkerBase_Icon.MarkerIconBase` | Add with `markersHandler.AddSolarSystemBasedMarker(markerID, cls, mapPositionLocal=..., mapPositionSolarSystem=handler.position, solarSystemID=...)`. Put the ID in `handler.localMarkerIDs` and the handler removes it when the system collapses. |
| UI over the star map | `Container(parent=MapViewPanel.GetIfOpen().mapView, idx=0, align=TOALL, state=UI_PICKCHILDREN)` | Draws above the map's own HUD and closes with the map. Children that take clicks use `UI_NORMAL`; the layer itself must stay `UI_PICKCHILDREN` or the camera stops moving. |
| A system's screen position | `mapView.markersHandler.GetMarkerByID(systemID).projectBracket` | `rawProjectedPosition` in viewport pixels, `isInFront`. In the layer: `ReverseScaleDpi(viewport.x + mx) - layerLeft`, with `viewport = mapView.sceneContainer.viewport`. Works for markers that are not drawn. |
| Polylines and rings | `carbonui.primitives.vectorlinetrace.VectorLineTrace` | `lineWidth`, `isLoop`; `AddPoints([(x, y), ...], rgba)`. Re-plotting is slow: `Flush` and `AddPoints` on 30 rings of 64 points cost 12.7 ms, `UpdatePoint(index, x, y)` 108 ms. Don't animate one. |
| Rings that resize every frame | `carbonui.primitives.vectorarc.VectorArc` | `radius`, `lineWidth`, `lineColor`, `fill=False`, `startAngle=0`, `endAngle=2*pi`. Centred on `left`/`top`, not on left + radius. Setting `radius` on 30 of them costs 0.03 ms. One arc longer than about 40,000 px (a full ring of radius 7,000) tears the sprites and labels drawn with it into streaks, even off screen; draw only the visible span with `startAngle`/`endAngle`, which run clockwise from +x in screen coordinates. |
| Zoom a whole group | `carbonui.primitives.transform.Transform` | `scale=(s, s)`, `scalingCenter=(0.5, 0.5)`; children, labels included, scale with it. 5,485 sprites zoom for 0.01 ms a frame. |
| Glow | `carbonui.primitives.gradientSprite.GradientSprite` | `radial=True`, `rgbData=[(0, rgb)]`, `alphaData=[(0, 1.0), (1.0, 0.0)]`. It renders its texture in Python: 130 ms for each new gradient, so never create one while drawing. Three stacked translucent discs look close enough. A filled disc: `Sprite(texturePath='res:/UI/Texture/circle_full.png')`. |
| Properties set every frame | Any primitive | Setters are slow: a sprite's `opacity` reads a client setting on every write (500 writes cost 5 ms). Keep what you last wrote on the element (`element.luAlpha = ...` works on every primitive) and write only changes. |
| A region's systems and jumps | `eve.client.script.ui.shared.mapView.mapViewData.mapViewData` | `GetKnownRegion(id).solarSystemIDs`; `GetKnownSolarSystem(id)`: `center` (metres), `neighbours` (gate-connected systems), `constellationID`, `regionID`. Domain's 189 systems, 22 neighbours and 285 jumps build in 51 ms. |
| Which way the stock map faces | Measured | Top-down at yaw 0, screen x and y follow (x, -z) of `center`: Domain fits 91 px per light year at zoom 20,000, median 34 px off. |
| A gate's destination | `cfg.evelocations.Get(gateID).name` | The destination system's name ("Hedion"), so match it against the system's neighbours. |
| Taking the mouse from the map | A `Container` subclass, `state=UI_NORMAL`, inside the layer | `OnMouseWheel` (`uicore.uilib.dz`, 120 a notch), `OnMouseDown(button)` with `uiconst.MOUSELEFT`, `OnClick`, `OnDblClick`, `GetMenu`. Pan by reading `uicore.uilib.x`, `y` and `leftbtn` each frame. `uicore.uilib.mouseOver is surface` says the mouse is on it and not on a HUD panel. |
| The stock menu for any item | `sm.GetService('menu').CelestialMenu(itemID)` | Returned from `GetMenu`, it opens the client's own menu (18 entries for a system). |
| A star map that has just opened | `mapView.constructSceneThread` | Not None while the map builds; when done the map calls `sceneContainer.Show()`, undoing a hide set earlier, and its markers exist only after it. |
| One frame | `blue.pyos.synchro.Yield()` | Wakes once a frame. Moving 600 primitives costs about 1.6 ms of Python; creating them about 50 ms, so create once and move them. A `left` or `top` beyond int range raises `TypeError: displayX is type 2, got long`. |
| Celestials of any system | `cfg.mapSolarSystemContentCache[systemID]` | `planets`, `stargates` and `star` (`star.statistics.spectralClass`). A planet's `moons`, `asteroidBelts` and `npcStations` are optional fields (test with `__attributeIsPresent__`), and a moon can carry `npcStations`. Positions in metres. A gate's `destination` is the far gate's ID. No `orbitIndex`; names from `cfg.evelocations`. Matches the SDE for all of Domain. |
| Star map scene | `mapView.sceneContainer`, `mapView.camera` | `sceneContainer.display = False` hides the 3D scene but not the system labels. `camera.viewMatrix` times `camera.projectionMatrix` reproduces `projectBracket` exactly. The expanded system's handler scales by 5e-12 units per metre. The wheel stops at distance 1; below about 0.5 the float32 scene visibly steps. |
| One-line labels | `EveLabelSmall(..., maxLines=1)` | |
| Pictures made at run time | Write a PNG under `blue.paths.ResolvePathForWriting(u'cache:/Pictures/...')`; use the `cache:/Pictures/...` path as `texturePath` | How the photo service loads portraits (`evePhotosvc`). Read from the client's code, not yet seen on screen. |
| Keys while the map is active | Set `MapViewPanel.OnShortcutKeyDown(panel, modkeys, vkey, flag)` | The active window's handler runs before the client's key bindings; returning True consumes the key. A map opened from code leaves the desktop active: call `panel.SetActive()`. |
| Which system labels the map shows | Instance-wrap `mapView.GetAlwaysActiveSystemIDs`, then `mapView._UpdateActiveMarkers(mapView.GetSelectedItemID())` | Adds labels; the stock map still labels the selection's neighbourhood. |
| Right-click on the map | `MapViewNavigation.GetMenuForObjectID(nav, objectID)` for systems; `markers.mapMarkerCelestial.MarkerSpaceObject.GetMenu` for belts in an expanded system | Return `[]` and no menu opens. |
| Left-click on a system or belt marker | Instance-wrap `mapView.SetSelectedMarker(markerObject)` | Both the marker's and the map's own pick end here. |
| What the mouse is over on the map | `mapView.hilightID` | The system the map's own picking found, or None. |
| Expanded system | `mapView.currentSolarsystem.solarsystemID` | `camera.SetZoomDistance(1500)` collapses it. |
| The abstract (2D) map's layout | `evemap.map2d.coordinateOverrideController.get_coordinate_overrider_controller().GetOverridenCoordinates(systemID)` | `[x, z]` in metres for every k-space system, from `bin64/packages/evemap/overriddenCoordinates.json`: the SDE's `position2D` for all 5,485, identical. Screen x and y follow (x, -z). |

To decorate stock windows instead of adding new ones, wrap a stock class method, call the
original first, decorate after, and put the original back on dispose. The Activity SP
handoff's `SkillWindow.wrap` does this for the skill queue and catalogue, but those wraps
have only been checked against decompiled code.

## Mistakes already made

- **`self.state` on a window.** carbonui's `state` is the pick state, an int. Storing your
  data there broke every method that read it. Check a name with
  `hasattr(Window, name)` before using it on a subclass.
- **Calling the server from `GetMenu`.** The menu runs on the UI tasklet. Send the data the
  menu needs with an earlier reply. LU Command fetches a system's belts when the mouse
  first rests on it, and an order aimed at a system whose belts have not arrived waits
  for them.
- **`LookAtMarker(..., zoomDistance=150)` on the star map.** It lands tens of thousands of
  units out once the camera has moved, so the system never expands. Set the distance
  separately. A map that has just opened has no `markersHandler` for a moment; wait for it.
- **Old clients after a restart.** The window code comes with the login. After a server
  restart, players must log in again, and `/lucommand` tells them so.
- **Glyphs typed into the source.** A `u'·'` written as the character itself reached the
  client as `Â·`. Write `u'·'`; the file must stay ASCII.
- **Escape on the full-screen map.** A key the layer does not consume reaches the client's
  own binding, and Escape closes the map. The layer consumes Escape only when it has
  something to cancel.
- **Reassigning a crew that is in space.** The contract service refuses a new belt while
  the crew has hulls (`SITE_REASSIGN_REQUIRES_STAND_DOWN`). LU Command orders standby
  first, then the belt.
- **Windows over the map.** The overview and other windows in `uicore.layer.main` draw
  above a full-screen map, and in space the flight HUD covers its bottom. The command
  card moves above the HUD; nothing moves out from under the player's windows.
- **Opening every system at once.** Following the mockup, a system starts to open at a disc
  radius of 16 px and is fully open at 70 px. At mid zoom on a 2504 px map that opened 61 Domain systems, about 1,800
  primitives, at 20 ms a frame. The zoom view scales those thresholds with the screen and
  opens at most the 10 nearest the centre, building one new system a frame.
- **A dive nobody asked for.** The zoom view first flew into the stock map's selected item,
  which is the pilot's system by default, so `V` always landed inside a system. It now dives
  only into a system under the mouse.
- **A lambda as a control's callback.** carbonui signals refuse lambdas and keep only weak
  references, so a bound method of a short-lived object stops being called. The LU Corp
  window passes `CorpHook(func).Call` and keeps the hook on the widget (`widget.lu_hook`).
- **Assuming the last child draws on top.** In carbonui earlier siblings draw over later
  ones. Anchored aligns (`CENTERLEFT`, `CENTERRIGHT`, ...) place a child against the
  parent's whole area and ignore what the pushed siblings took; `left` on a right-anchored
  child is the offset from the right. `TOALL` takes no space, so `TOALL` siblings overlap.
- **Rebuilding a page on a poll.** A rebuild throws away what the player is typing and
  closes an open drop-down under the pointer. The LU Corp window skips the rebuild while a
  field it drew has focus and has not sent its value, or while one of its combos is open.
- **Gridcheck's pointer leaves no mouse behind.** After `client_pointer` the client reads
  the mouse at (-1, -1), so hover cannot be driven that way. Call
  `mapView.OnMarkerHovered(systemID)` as the map's own picking does.

## Development loop

1. Compile the Python with the client's own interpreter before restarting anything:

   ```python
   d = r'<repo>\server\src\_secondary\luCommand\client'
   src = open(d + r'\window.py', 'rb').read() + '\n' + open(d + r'\zoomView.py', 'rb').read()
   compile(src, '<lu-luCommand>', 'exec')
   ```

   Run it with gridcheck's `client_eval`. Local Python 3 catches less.
2. Client-only change: run gridcheck's `lu_reload`. Without gridcheck's tools, reload the
   module in the running client by hand, with `src` read as above.

   ```python
   import __builtin__
   h = getattr(__builtin__, '_lu_client_module_luCommand')
   h.dispose_controller()
   ns = {'__builtins__': __builtin__, '__name__': 'lu_client_luCommand'}
   eval(compile(src, '<lu-luCommand>', 'exec'), ns)
   h.controller = ns['install'](h.sm, h.session, h.usable)
   ```

   `h.usable` is false in a client that installed the module from an earlier server
   process; pass `lambda: True` there.

3. Server change: restart the server and launch the client again.
4. Look at it: `client_screenshot`, `client_ui`, `client_click`, and `client_events` for the
   client's exceptions.

Gridcheck 0.3.8 (a local tool, not in this repository; its `VENDOR.json` names the version) starts the
server with a system Node rather than Questline's Electron Node, takes environment variables
on `up` (`env`), and attaches its client agent through the token login. An older copy crashes
on `better-sqlite3` under Questline and attaches to no client. An MCP server started before a
re-vendor runs the old code until Questline restarts it; `GRIDCHECK_NODE` names the Node to use
when only `node.cmd` is on the path.

As of 2026-10-20, `client_pointer` clicks can't drive the zoom view. The client reads the
real OS cursor again, so a handler sees a different `uicore.uilib.x`/`y` from the one the
click was sent at. Pin the view's cursor and call its handlers instead:
`z = getattr(__builtin__, '_lu_client_module_luCommand').controller.layer.zoom`, then
`z.Mouse = lambda: (x, y)` and `z.Click()`, `z.Menu()`, `z.OrderAt(...)` or `z.EndBox()`.
For a hover card, set `z.Hover = lambda: None` and `z.hover = (kind, serial, entityID)`.
Delete the patched attributes afterwards.

## LU Command

An RTS view for hiring crews and giving them orders, drawn only inside LU's zoom view over
the client's star map. It began from the mockup in
`nimbalyst-local/mockups/lu-command-rts-overhaul.mockup.html`; since v0.20.0 its HUD and the
crews on the map follow the RTS redesign mockup (not in the repository). `/lucommand`, its Neocom
button, or `V` on the 3D star map opens the zoom view with the HUD on it; `V`, the top bar's
"<- Star map" crumb or Esc at the top returns to the stock map. The layer attaches
whenever the new star map is open but stays hidden until the zoom view opens. The stock
map gets nothing from LU Command: no HUD, plates, labels, crew markers, right-click orders
or menu entries. Its only hook is the map's key handler, for `V`.

```mermaid
flowchart LR
  P["Player: keys, clicks, right-clicks"] --> L["RtsLayer on mapView<br/>window.py"]
  L -->|"GetState every 4 s"| S["luCommandService"]
  L -->|"GetSystem once per system"| S
  L -->|"GetGrid every 2 s in grid view"| S
  L -->|"Order, Hire, Dismiss"| S
  S --> H["/hireling commands"]
  S --> G["crewGrid: live scene or simulated"]
```

- **Layout.** Four panels around the map: a top bar, the forces rail on the left, the events
  feed on the right and the command dock along the bottom. The rail starts below the
  client's info panel (location and route), and the dock sits above the flight HUD. Buttons,
  role glyphs and camera controls use the client's own `eveicon` set; ships are their hull's
  type icon, and the map keeps hull icons and overview brackets. Every squad has a role
  colour, used in the rail, the dock, the plates and on the grid: mine amber, haul violet,
  escort green, combat blue, logi teal.
- **Top bar.** The crumbs ("<- Star map", `New Eden`, the region and below), a Live or
  Simulated chip at grid level, and a Universe, Region, System and Grid switch, each step
  with its key.
- **Forces rail.** Each op with a status chip (Running, Rallying, Returning, or Engaged
  while any of its squads has hostiles on grid) and its ore today, then its squads; hired
  crews come after. A squad row has its control-group digit, its role glyph, its tag and
  name, its hulls present, what it is doing (hostiles first) and the one bar that matters for
  its role: ore hold, cargo, health or route. `1`-`9` select, a second press frames the
  squad, `Tab` cycles and `.` picks the next idle crew. A selected combat squad lists the
  hostiles on its grid. The foot holds the corp home, Hire crew and the key hints, and the
  header says when crews are off on the server.
- **Command dock.** With a squad selected, three columns. Left: its glyph, name and op,
  Frame (`F`) and Grid (`G`), its role's meter and its hulls, each with S/A/H and hold bars,
  red once in armour. Middle: its orders, Mine (`M`), Escort me (`E`), Stand by (`S`), Go
  home or Recall op (`H`) and Withdraw (`W`). The current order is tagged CURRENT; one that
  does nothing for this squad now is greyed, and its hint says why. Right: the operation
  (its squads, ore so far, Formation on a combat op, Reinforce, Stand all by, Recall op, and
  Corp to open LU Corp), or a hired crew's contract with Dismiss, held for a second. With
  hulls selected on a grid it becomes the ship dock (see [Ship orders](#ship-orders)).
- **Events feed.** What changed between two polls: arrivals, idle crews, hostiles on a
  grid, attacks, full holds, deliveries, hires and departures. Repeats merge into one row
  with a count, fights are pinned to the top, and each row says how long ago it happened. A
  click selects the crew and frames it, or opens its grid when it has hostiles.
- **Placeholders.** Drawn as the mockup has them but not hooked up, each with a "Not
  available yet" tooltip: the search box, the Mining, Combat and Idle filters, Draft op,
  the roam's Next, and Mute info. The rail's All filter is the only one that works.
- **Plates on the map.** Each op is one plate at each spot where its squads are; hired
  crews at one spot share a plate. A header with the op's status dot, name and where it is
  (`BELT 1`, `ENGAGED`, `EN ROUTE`) sits over a framed row with a unit per squad: its lead
  hull's icon in a frame of its role's colour, its tag, its hull count and the rail's bar
  under it, with a red corner while hostiles are on its grid. The plate stands below and left
  of its system on a leader line, so the name stays clear, and drops further as a system
  opens, since a planet has two lines of labels under it. On a region's tile or pill it is
  the row alone, above the tile's right end. The selected squad's unit is tinted and its
  plate and leader turn amber. Hovering a unit lists the squad's ships, each with its hull's
  icon, type and pilot (12 at most, then "and N more"); a click selects the squad. A crew
  between systems rides the gate line with its remaining route and a ring and ETA at its
  destination. Systems with a crew, and the selected crew's route, keep their labels. An
  op's staging system keeps its ring, but its OP tag shows only while no plate repeats it.
  The "Group by op" tab of earlier versions is gone: a plate always groups an op's squads.
- **Smart right-click.** With a crew selected, right-clicking a system or a belt gives the
  obvious order and no menu: a mining crew mines the clicked belt, or the system's best
  free belt; an escort wing escorts you in your system and goes home in its home system.
  The tooltip says what will happen first. With nothing selected, with Alt held, or when
  there is no sensible order, the stock menu opens as before. `M` and then a left click
  does the same as a right-click.
- **No target panel.** The panel of a system's belts by planet was removed on 2026-10-20
  (v0.8.0). Belts are ordered from the map: right-click one, or `M` and a click.
- **Grid view.** `G`, double-clicking a plate's unit or a rail row, or Grid in the dock. The crew's
  ships in the middle, rocks, mining lasers, other ships with their velocity, rings at 10
  and 30 km and at the crew's retreat range. A readout says what the pilots see and what
  they will do; the overview lists the grid by threat and the crew's ships with shield,
  armour and hull. **Live** while the crew has hulls in space. Otherwise it is
  **simulated**: the crew is virtual, has no grid and does not mine, and the view shows
  the Living Universe flights in its system placed by a seed. The view says which.
- **Hire.** A drawer listing every crew package with its price and payroll; hiring needs
  the pilot docked, and that station becomes the crew's home.
- **The stock star map is left alone.** Crew markers in expanded systems, crew labels,
  smart right-clicks and the LU Command entry in right-click menus (on the map and in
  space) were removed on 2026-10-20: LU Command shows only in the zoom view.

### The zoom view

LU's own drawing of New Eden, option B in
`nimbalyst-local/mockups/rts-seamless-zoom.mockup.html` with the cluster level of
`lu-command-universe-tiles.mockup.html`: one camera from all of k-space down to a crew's
grid, through region, system and planet levels. `V` on the 3D star map, `/lucommand` (or
`/lucommand view`) and the Neocom button open it; on the 2D map it asks for 3D. The stock map
keeps the galaxy and is not changed: the view lies over it inside the layer and hides its
scene and markers only while it shows.

- **Handover.** The view opens on the region the stock map is on (the system under the mouse,
  else the map's selection, the selected crew's system or the pilot's), at the scale and
  position that best fit where the stock map drew each system. Each system then glides from
  the stock map's spot to the flat layout over 0.55 s. With the mouse on a system, `V` also
  flies into it.
- **Cluster.** Wheeling out past a region shows every k-space system and the gates inside
  each region, where the client's abstract map puts them (see [The cluster](#the-cluster)).
  Neighbouring regions are joined by one line, which dips under any region it crosses
  (see [The galaxy](#the-galaxy)). Active regions, the
  pilot's and those with a crew, are drawn in security colours and boxed; the rest are grey.
  Each region's name sits at its centre with its crews' plates above its right end and a
  line under it: crews and ore today, "Under attack" with a red corner when a crew's grid has
  hostiles, or "You are here" with a gold dot and the YOU tag. Hovering a name shows the
  region's systems by security, its jumps from you and your crews there; double-click opens
  it. `ZOOM_CLUSTER_STYLE = 'tiles'` in `zoomView.py` draws v0.9.0's tiles instead: one per
  region, with a line between regions joined by a gate.
- **Region.** Systems coloured by security, jump lines (purple between constellations),
  neighbouring regions as pills at the edge, pointing their way, names as the zoom makes
  room, crew plates. The cluster's lines between regions fade out as a region opens, so
  only its own jumps and its gates out cross it. Only the region at the centre has its
  systems built. Panning across a
  border cross-fades into the next region over 0.35 s; the last 4 stay built for a quick
  return.
- **System.** Zooming in opens systems smoothly: the star, planets on the mockup's log
  orbits at their true bearings, gates, one pip per moon, belt and station, then numerals and
  counts. Jump lines leave from the real gate, and a crew's plate moves from its system to
  the planet of its belt or home station. Planets and moons are drawn as in
  `lu-command-map-polish.mockup.html`: a disc of fractal noise through a colour table for
  its kind, a faint atmosphere, and a shade lit from the star (see [Planet and moon
  art](#planet-and-moon-art)). A planet's stations get the overview's station bracket beside it
  before it opens. Gates use the overview's stargate bracket, coloured and labelled with
  their destination's security.
- **You.** The pilot is a gold ring and a YOU tag on the deepest thing drawn: the system,
  the planet, the station or belt, or the pilot's own ship on a crew's grid. The tag goes up
  and to the right, or to the first side clear of every plate (`you_tag_spot`).
- **Planet.** A planet's disc opens into its moons, belts and stations, laid out one level
  down the same way, from the client's own celestial cache: no server call. The pips fade
  out, the planet takes its full name, and a crew's plate moves on to its belt or station.
  At most 8 planets open at once, nearest the centre,
  and one new one is built a frame.
- **Grid.** A belt, station or gate opens into a disc with a 45 km radius at true scale,
  in `crewGrid.js`'s km east and north of the crew. The point holds still while the crew
  works and follows it only when the crew's centre drifts 20 km (a warp to a new site, or
  most of the crew sent across the grid). Where a crew is anchored, the disc draws its
  `GetGrid` reply. Your hulls are overview brackets in their squad's role colour, with
  lasers to their rocks. Unselected hulls share one tag per squad (`M2 ×3`) once the disc is
  wide; selected ones list their squad tag, type and name in a column to their left, each on
  a leader line. Rocks are their ore's icon. Hostiles and you are ringed. Others
  get a 25 s velocity line. Anything past 45 km is pinned to the rim with its distance.
  Rings at 2, 5, 10, 20 and 40 km show once they are 24 px wide, with the retreat ring
  when it fits. Hovering a ship or a rock shows a card. For a ship: its type, its crew or
  standing, what it is doing, its distance from you, its speed and its ore hold. For a
  rock: its ore, what is left and which of your hulls mine it. Above it: what the
  pilots see, the node and **LIVE** or **SIMULATED**. A live snapshot moves along its
  velocities for up to 3 s. The plate fades as the crew's ships appear. A docked crew, and a
  node with no crew of yours, draw an empty disc that says so.
- **Grid requests.** `GetGrid` is asked for once a disc is about 26 px wide, before it is
  drawn, then every 2 s while live and 4 s while simulated, and stops when the disc closes.
  At most 4 discs at a time, nearest the centre. A docked crew is not asked for.
- **Moving.** Wheel zooms about the cursor, down to the smallest disc under it (a system,
  planet, gate or grid), and never pulls out while going in. Inside a grid it goes on until
  2 km fills the screen (`ZOOM_GRID_FLOOR_KM`). Drag pans, also inside a grid; Shift-drag
  inside a live grid disc at grid level draws a selection box. Middle-drag always pans.
  Double-click dives
  into a system, planet, belt, station or gate, flies a crew's plate into its grid, or zooms
  4x on empty space. Wheeling out goes on past the region to the cluster, stops when the
  cluster fills three quarters of the screen, and never leaves the view. Esc goes up one
  level (grid, planet, system, region, cluster), then drops the selection, then returns to
  the stock map, as do `V` and the "<- Star map" crumb. The crumbs (`New Eden`, the region
  and below) name each level and fly back up to it. A system in another region (a crew
  there, a double-click on a neighbour, a tile or a pill) flies to that region; during a
  flight only its destination region is built.
- **Grid key.** `G`, the Grid tile, double-clicking a card or an alert's Go fly into the
  crew's grid instead of opening the grid view; `G` again goes up to its planet. F frames the
  crew at the level the camera is at. A crew between systems, or one anchored at the sun (an
  escort wing escorting you), has no node and still gets the grid view.
- **Orders.** As on the stock map: right-click a system, star, planet or belt with a crew
  selected for the smart order, no menu. On a planet that is its first free belt; on a belt,
  that belt. On the crew's home station it goes home; any other station, moon or gate opens
  the client's own menu, as does Alt. `M` then a click does the same. The rail, dock, feed
  and keys are the layer's own.
- **Cost.** Domain builds in 51 ms. A draw is skipped when nothing moved; panning the region
  costs 3.2 ms a frame (p95 7.4), a full zoom into Amarr 5.3 ms (worst 15.7), measured at
  2504x1361. A zoom from the region into a live grid: 7.0 ms a frame (p95 17, worst 31) once
  its pools exist, 6.5 ms (worst 44) the first time. Region to system and back costs the same
  as before the planet and grid levels within 1 ms, measured side by side. Since v0.9.0 the
  cluster builds once a session in 24 ms, Domain with its tiles and pills in 65 ms, and
  frames at cluster and region level cost 2.0 ms (median). For v0.10.0's galaxy, see
  [The galaxy](#the-galaxy).

### The cluster

The view lays every k-space system out on CCP's 2D schematic, the abstract star map's
layout, rather than the 3D map seen from above: each system sits about one step from its
neighbours, so a dense region and a sparse one open with the same room. The client ships
the schematic (see the coordinate overrider in [Client classes](#client-classes-known-to-work-in-build-3396210)),
so it costs no login payload or server call; without it the view falls back to the 3D
centres.

On the schematic, neighbouring regions touch or overlap, and their tiles would too. So each
region is shifted once, by a table built offline: `node tools/lu-command/build-region-spread.js`
reads `_local/sde/`, pushes the 70 region boxes apart as the mockup does, then separates them
until no two tiles overlap, and writes `client/regionSpread.py` (17 ms, largest shift 27.7 ly).
Regions never move after that; only the camera does. Rebuild and commit the table when the SDE
adds or moves regions; `ZOOM_SPREAD_SDE_BUILD` records the build it came from. The mockup's
pair checks are too slow to run in the client's Python 2.7.

Region names, pills and plates are framed inside the part of the screen clear of the
rail, feed, top bar and dock (the layer's `MapRect`, read by `ClusterRect`). Whether a region is open depends
only on zoom: its extent over that area's shorter side opens it from 0.32 to 0.62
(`ZOOM_REGION_OPEN`), and it stays open down to 0.28. Below half open the view counts as the
cluster level, so a pan between regions never reads as one.

### The galaxy

At cluster level `Galaxy` draws all 5,485 k-space systems and the 6,619 gates inside regions.
A region's name is a `Tile` built bare: no box until hovered or active, and no security bar.
So hover cards, double-click, crew plates and the YOU tag work as they did on tiles.

Between regions it draws one line per neighbouring pair: 161 instead of the 370 gates. The
spread pulls neighbours apart, so every gate between them was a long line, and most crossed
other regions. `region_links` keeps the gate that is shortest on the spread schematic. Where
that line passes over a third region, it is cut, as if tunnelling under it, and fades over
1.2 system steps (`ZOOM_LINK_MOUTH`) at each mouth. A region covers the lattice-sized cells
around its systems and their eight neighbours. The line is sampled every quarter step, and
pieces shorter than half a step are dropped. That leaves 222 pieces: 115 whole lines and 107
ending at a tunnel. They are worked out once a session, in 32 ms in the client, and cached
on the cluster. Every gate still draws once a region opens, from the region's own map.
`nimbalyst-local/mockups/lu-command-region-links.mockup.html` compares this with border
stubs and with lines hidden until hovered.

Its cost rules:

- **One render object per trace.** Everything sits in four `VectorLineTrace`s: dots and gates
  for the rest of the galaxy, and dots and gates for the regions the view draws itself (the
  focus). A vertex colour switches a trace off between strokes. Fill a trace with one native
  `renderObject.AppendVertices` call, 4 ms for 28,000 vertices; the `VectorLineTrace` wrapper
  takes 108 ms for the same call because it corrects colours in Python. Clear one with
  `del renderObject.vertices[:]`, since `SetVertices([])` leaves them in place.
- **Move it with `Transform`s.** A pan or zoom writes only scale and translation, which cost
  nothing measurable.
- **Never write a trace's `lineWidth` or `opacity`, or a parent's `opacity`.** Each write
  re-tessellates the traces natively, about 15 ms a frame here. The galaxy fades under
  background-coloured `Fill`s instead, one quad each: one over the whole galaxy and one over
  the focus, which fades as its regions open. The covers need the background solid under them,
  so the galaxy waits out the stock-map handover, and it is gone once the open region is
  2.6 times the view (`ZOOM_GALAXY_GONE`).
- **Build in pixels, not light years.** A `Transform` scales a line's soft edge with it, so a
  trace built in world units and scaled 8x draws 8 px of blur. Vertices are built in pixels
  from the camera centre at the current zoom, covering the view and one view's width and
  height around it.
- **Rebuild when the camera stops.** A rebuild costs 13 to 18 ms (5.5 ms of it Python, the
  rest native). While the camera moves, the traces only scale, up to 2x either way, or 3x during
  a flight (`ZOOM_GALAXY_STRETCH`, `ZOOM_GALAXY_FLIGHT_STRETCH`). They are rebuilt crisp once
  it stops, and a region moves into or out of the focus then too. Until then, an opening
  region draws over its own faint copy. The active regions changing, or the view leaving
  what the vertices cover, rebuilds at once. A wheel zoom of 4.8x rebuilds 4 times; a flight
  from the cluster into a region, 2 times in the air and once after.

Measured on 2026-10-20 at 2504x1361 with the client in the background, where it runs near
32 fps. Draw costs, median (p95), galaxy against tiles:

| | Galaxy | Tiles |
|---|---|---|
| Pan at cluster level | 1.2 ms (1.5) | 2.1 ms (2.4) |
| 4.8x wheel zoom and back | 1.2 ms (1.6) | 2.0 ms (2.4) |
| Flight from the cluster into The Forge | 2.5 ms (9.9) | 2.3 ms (8.4) |
| Flight from The Forge out to the cluster | 2.5 ms (15) | 2.3 ms (4.8) |

Frame intervals matched the tiles' 31 ms median everywhere. They differed only in the tails,
from the rebuilds: in the wheel zoom, p95 43 ms against 33; flying in, p95 47 ms against 39 and
worst 61 ms against 47; flying out, p95 48 ms against 44 and worst 52 ms against 48.

### Planet and moon art

The client's planet and moon type icons are square close-ups made for the info window, and
on a map they read as photos pasted on. The zoom view draws the mockup's look instead,
from pictures it renders itself (`art_jobs` in `zoomView.py`):

- **Surfaces.** One per kind, in two variants: gas giants as the mockup's `gas` or
  `gasPale`, then temperate, ice, oceanic, lava, barren, storm, plasma and shattered, by
  planet type (`ZOOM_PLANET_KIND`); moons grey or, one in three, brown. Each is value noise
  through the kind's colour tables (`ART_PALETTES`, the mockup's where it has one), cut to
  a disc with a glow for an atmosphere. 160 px for planets, 64 px for moons. The item ID
  picks the variant, so a body looks the same every time.
- **Shades.** The mockup's radial gradient lit from one of 16 bearings, 96 px. Each planet
  takes the bearing nearest its star; a planet's moons take the planet's.
- **Where they live.** `cache:/Pictures/LuCommand/art<ART_VERSION>/`, the folder where the
  client keeps its own portraits. The first time the view opens, a tasklet renders the 40
  PNGs, about 4 ms a frame (0.7 s in all under CPython 3.13), and later logins only find
  them. Until a picture exists its body is a plain disc in the kind's colour. Change
  `ART_VERSION` whenever the art changes, so old pictures are not reused.

### Ship orders

On a live grid, your crew's hulls take orders one by one, RTS style. A simulated grid
draws its hulls but refuses orders: a virtual crew has no ships to move.

- **Selecting.** Click a hull to select it, and Shift-click to add or remove one. Shift-drag
  a box inside the disc to select every hull in it instead, haulers included; a plain drag
  pans. A selection belongs to one grid, and selecting a hull selects its crew without
  moving the camera. A mining op's grid is the whole op's, like a combat op's: whichever
  squad is selected, the disc shows the rocks and every squad's hulls, so one box can take
  miners, haulers and escorts together. A digit key, a change of crew or a click on empty
  grid clears the selection.
- **Ordering.** While hulls are selected, the command dock becomes the ship dock: a tile
  per selected hull with its health and hold, the order buttons with their keys, and the
  squad's rocks, hauler and threats with Select whole squad. A targeted order shows a banner
  at the top ("Click a rock for 3 ships"), and its button stays lit until the click:

  | Key | Order | Target |
  | --- | --- | --- |
  | `M` | Mine | Click a rock |
  | `Q` | Move | Click a point on the grid |
  | `A` | Approach, to 1.5 km | Click a ship or a rock |
  | `O` | Orbit at 5 km | Click a ship or a rock |
  | `S` | Stop | Now |
  | `U` | Unload: jettison the ore hold for the hauler | Now |
  | `R` | Back to crew: hand the hulls back to the crew AI | Now |

  The first Esc cancels a targeted order and
  the second drops the selection. A right-click gives the obvious order: mine a rock, approach a ship, or move
  to empty space. Alt + right-click opens a menu of every order for what is under the
  mouse. Selected hulls get a frame, and a line runs to where each was sent.
- **What the server does.** `ShipOrder` checks that each hull is the crew's and that the
  target or point is within 150 km of the grid's centre, then hands the order to
  `setManagedCrewShipOrders` in `miningNpcOperations.js`. The orders live in
  `crewShipOrders.js` on the fleet's in-memory record. At most 40 hulls are ordered at
  once. Hulls that cannot take an order are skipped, and the reply says why: a hauler only
  flies (move, approach, orbit, stop and resume), and only in a crew that works on grid; a
  ship cannot fly at itself; and mining needs lasers. A hauler with an order leaves the
  jetcans to the crew's other haulers until it is told to resume; one already warping to
  deliver finishes the trip first.
- **How an order holds.** The crew's fleet tick reads a hull's order before choosing for
  it. The order holds until you give another or resume, or until the crew falls back to its
  origin (`retreatFleetToOrigin`, which a retreat uses), which clears every order. Orders
  are not saved, so a server restart drops them. The scene wakes a hull's NPC controller after every warp,
  and the controller's idle think stops a ship that is going somewhere, about 150 m after
  it set off. So while an order holds, the tick parks the controller in the dormant state
  the passive mining code already uses. Movement is sent again only when the hull has
  dropped it, not on every think. A move that the scene refuses 5 times is dropped. A move
  within 2 km of its mark has arrived. An approach or orbit whose target leaves the scene
  is dropped.

What ship orders do not do yet: orbit and approach ranges are fixed (5 km and 1.5 km);
virtual crews take no orders; and a laser line shows which rock a hull is assigned to,
not whether its laser is firing.

### Combat op orders

A squad of a player corp fleet op or roam (`kind: "op_squad"`, `combat: true`) gets its own
ship dock, its orders in four groups (Move, Engage, Support, Fleet) beside Range, Formation
and the fleet's calls. Its grid is the whole op's, not the squad's: every squad's hulls are on it, each
labelled with its squad tag (`D3`, `L3`, `T3`), so one selection can hold hulls of several
squads and a logi can be told to repair a DPS hull. The disc sits at the station, belt or
gate nearest the fight, so combat squads have a disc to select in.

- **Selecting.** As for crews, plus: double-click a hull to select its whole squad;
  Ctrl+1..9 stores the selection as a control group, and the digit alone brings it back
  (or selects crew N when the group is empty or gone).
- **Ship dock keys.** `Q` move, `A` approach, `O` orbit, `K` keep at range, `L` align,
  `W` warp (to a planet, moon, belt, station or gate in the system, or one of your hulls),
  `H` hold position, `S` stop, `F` attack, `T` tackle, `D` assist, `G` guard, `E` repair,
  `X` retreat, `R` resume (hand back to the op AI). `P` and `Y` call the fleet's primary and
  secondary. `B` sends the selected pilots home (they leave the op) and `J` moves them into
  another squad. `[` and `]` step the orbit and keep-at-range distance (1 to 50 km; 5 and
  10 km until set). Shift queues a click order behind the hulls' current one, up to 8; a
  queued move keeps the mode armed for the next waypoint.
- **Clicks.** Right-click a hostile to attack it, one of your hulls to guard it (repair when
  only logi hulls are selected), empty grid to move. Alt + right-click lists every order that
  fits what is under the mouse.
- **Op column.** `Z` cycles the op's formation (doctrine, line, brawl) and the Formation
  buttons pick one; `C` clears the primary and secondary, and on a fleet op `N` then a click on a system moves the op there.
- **What you see.** Fire beams from each hull to what it shoots, green beams to what it
  repairs, red and orange rings on the primary and secondary, health bars under your hulls
  once the disc is wide, and the op's formation, phase and primary on the disc's readout.
- **What the server does.** `ShipOrder` routes combat squads to `combatShipOrder`, which
  checks the hulls are the op's and the target is a foe, an op hull, or a point or
  celestial in reach (150 km of the grid, any celestial for warp and align).
  `playerCorpCombatControl.js` takes an ordered hull out of the op's FC fleet ("held") and
  flies the order until resume. On resume it warps back if it is over 150 km away, else
  flies back, and the fleet takes it once it is within 12 km of the commander (or after a
  minute), so an engaged fleet keeps fighting instead of forming up again. Keep at range
  opens the gap as well as closing it; approach only closes. Retreat warps to a celestial at
  least 1,000 km off and stops there. A primary reaches the FC's brawler wings through
  `fleet.calledTargetID`, which `allianceFcFleet.js` reads before a wing's own pick. New RPCs:
  `FleetOrder {serial, order: primary|secondary|clear|formation, targetID, formation}`,
  `MemberOrder {serial, characterIDs, order: home|join, squadID}` and
  `MoveOp {serial, systemID}`. Each pilot has a token bucket of 8 orders refilling at 4 a
  second; past it the reply is "Too many orders: wait a moment."
- **Rules.** A player's explicit attack, tackle or primary may name any pirate NPC on grid,
  even one the op's ROE would skip; never a player, another op or an LU non-pirate. Orders
  live in memory, so a restart or a stand-down hands every hull back to the op AI. A
  simulated op grid takes only Home and Join. Tackle keeps guns on, since member fits carry
  no disruptors. Dev commands mirror the RPCs: `/corpmember op hulls|ship|fleet|home|join|move`.

A crew only has hulls, mines and fights while a player is in its system. The server
simulates nothing else for a virtual crew, so the layer says "virtual" rather than show
a grid that does not exist.

Every action is a `/hireling` command run for the pilot, so the hireling rules and
messages apply unchanged. `/hireling order <contract> mine <asteroidBeltID>` sends a mining
crew to a belt anywhere (`industrialHirelingsRemoteSitesEnabled`,
`industrialHirelingsTravelToOrderEnabled`); an ore anomaly's site ID works the same way, and the crew
moves on to another free site in that system within about 30 seconds of the anomaly ending, with or without a player there (an anomaly must be open, with ore
left, no rats and no other mining wing on it). A crew with hulls in space is ordered to stand
by first, because the contract service refuses a new belt until it has stood down.

What the server adds for the layer, in `luCommandService.js` and `crewGrid.js`:

| Data | Source | Cost per call |
| --- | --- | --- |
| Grid summary per crew: hostiles, neutrals, rocks, nearest hostile, fleet state, ore hold | The crew's live hulls in their scene; hostile is the crews' own retreat rule, a pirate with a bounty | One bubble read per crew with hulls; nothing for virtual crews |
| Ore in the holds by type, at most 8 types | `getNpcOreCargoSummary` on each miner and hauler, summed | Part of the grid summary's hold read |
| Ships per crew, at most 40: type and pilot | Contract members; an op squad's attendees | A field read |
| Ore delivered today | `contract.oreDeliveries`, written by the hireling runtime's 5 s pass from the fleet's delivered total | A field read |
| Payroll | `contract.activePayrollISKPerHour` | A field read |
| Belts by planet, with what is left | World data, and the saved rock rows in `miningRuntimeState`, cached 10 s per system | Once per system |
| Grid snapshot | Live: ships within 150 km and rocks, at most 80 and 40. Simulated: LU flights in the system, cached 10 s | Every 2 s while a grid view is open |

Configuration: `luCommandWindowEnabled` (default false in the public build) decides whether LU Command
is offered: off hides its Neocom button, star-map keys and the Open LU Command button in LU Corp, and the
server refuses the Command-only requests (GetState, GetSystem, GetGrid, Hire, Order, ShipOrder), `/lucommand` and `/lucommand view` (`/lucommand corp` still opens LU Corp; Dismiss and the op order requests are not refused);
the module still loads, because LU Corp rides in it. `luCorpOpsEnabled` (default false) hides the Operations tab
and refuses new ops. Existing worlds keep their stored `luCommandWindowEnabled`; `tools/lu-update/set-corp-ops-on.py <install dir> --add-missing` turns Operations on before the first start. Crews also need `industrialHirelingsEnabled` (false in the shipped
`config/xeve.json`) and `industrialMiningCrewsEnabled` (true); the forces rail says so
when they are off. The layer needs the new star map; with the classic map setting on,
`/lucommand` says so.

Files:

| File | Role |
| --- | --- |
| `server/src/_secondary/clientDelivery/clientLoginDelivery.js` | Module registry and login composition |
| `server/src/_secondary/clientDelivery/bootstrap.py` | Client-side loader shared by every module |
| `server/src/_secondary/luCommand/server.js` | Registers the service and the client module |
| `server/src/_secondary/luCommand/luCommandService.js` | RPC methods |
| `server/src/_secondary/luCommand/crewGrid.js` | What a crew's pilots see, live or simulated |
| `server/src/_secondary/luCommand/client/window.py` | The layer's HUD and the star map's key hook (login module) |
| `server/src/_secondary/luCommand/client/zoomView.py` | The zoom view, joined to `window.py` at login |
| `server/src/_secondary/luCommand/client/lu_ui.py` | The Corp widget kit and layout engine (login module) |
| `server/src/_secondary/luCommand/client/lu_ui_pages.py` | The Corp pages' block components (Corp page chunk) |
| `server/src/_secondary/luCommand/client/corpLoader.py` | The lazy Corp page loader and its Neocom button (login module) |
| `server/src/_secondary/luCommand/client/corpWindow.py` | The [LU Corp](#lu-corp) window (Corp page chunk, fetched on its first open) |
| `server/src/_secondary/luCommand/client/regionSpread.py` | Generated: each region's shift on the schematic, joined before `zoomView.py` |
| `tools/lu-command/build-region-spread.js` | Builds `regionSpread.py` from `_local/sde/` |
| `server/tests/clientLoginDelivery.test.js`, `luCommandService.test.js`, `industrialHirelingSiteOrder.test.js`, `luCommandRegionSpread.test.js` | Stub tests; the last checks the spread's separation and that the committed table lists the 70 regions in ASCII |

What it does not do yet: order queues and attacks for mining crews (combat op squads have
both, see [Combat op orders](#combat-op-orders)), selecting several crews, moving an escort
wing to a system, and an expected-yield estimate for each crew package. Each needs server orders or data that do not exist;
[RTS-IDEA.md](RTS-IDEA.md) lists them.

## LU Corp

The window where a player CEO runs an NPC player corporation. `/lucommand corp` or its
Neocom button opens it (window ID `LuCorpConsole`). A grouped menu on the left switches pages:
Corp (Overview, Members, Ladders, Recruitment), Work (Production, Operations), Money (Finance,
Programs) and Settings. A compact header shows members, wallet, earned in 24 h with the tax
and reputation. The window has three layouts by width (large from 1180 px, medium from 900,
small below, where the menu is an icon rail).

- **Overview.** What needs the CEO, grouped by area (Production, People, Ladders, Money,
  Recruitment), tiles for who is working, production, operations and earnings, and recent work.
- **Members.** A table grouped by state or career. Opening a member shows its detail: Summary,
  Skills, Fits & ships, Work and History, read with `GetMemberDetail`.
- **Ladders.** One career at a time: each step's `[Auto Corp]` fit and skill plan, who flies
  it, and setup problems with how to fix them.
- **Production.** Goals, Blockers (grouped by what fixes them), Jobs (the job board, read with
  `GetJobBoard`), Work Queue, Hulls & ammo, and Couriers & R&D.
- **Operations, Recruitment, Finance and Programs** as before, in the new frame; Programs holds
  the ore buyback (always on) and SRP.
- **Settings.** Ships & stock, hangar divisions, industry, explorers, tax & wallet, one row per
  setting, edited in place.

Only the CEO changes anything; for other members every control is drawn disabled. Data comes
from `GetCorp` (and the page reads above). Actions are `luCommand` RPCs, and the window's newer
actions go through `CorpCall` with a method name, which the corp's `luCommandBridge` answers
(`server/src/_secondary/playerCorporations/luCommandBridge.js`).

The code is `server/src/_secondary/luCommand/client/corpWindow.py` and its page components in
`lu_ui_pages.py`: they do not ride in the login module. `corpLoader.py` (login module) installs
the Neocom button and fetches one Corp page chunk through the `luCommand` service's
`GetClientPage` on the first Corp open (any Corp entry: the Neocom button, `/lucommand corp`, the
window's Corp button), evaluates it in the module and builds the window. The client caches the
chunk in the module namespace, so a second open fetches nothing; a character switch is a fresh
module namespace and fetches it once. The request carries the module's version and a server at
another version refuses it, so old and new page code never mix. A failed fetch opens no window
and says one plain line (`LU Corp could not load: ...`); the login and LU Command itself are
unaffected. With `luCorpUiMode` at "ours" the same chunk is
LU Corp UI v2's stand-in (`luCorpUi/client/luCommandCorpStandIn.py`) and v2's own module owns the
button. Comment and blank lines are emptied before packing
(`clientDelivery/clientPythonSource.js`), so both the login module and the chunk stay small; line
numbers in client tracebacks still match the files (the chunk's numbers are offset by the theme
and layout lines ahead of it).

## LU missions client

LU missions (supply shortages, the sample agents' missions, freight couriers) use content IDs
910000000-910999999, which the client's static mission data does not have. Its readers raised
on them: the Opportunities board (`content_tag_ids`) and the mission tracker (`node_graph_id`).
The `luMissionsClient` module, sent at login whenever the missions framework or the sample agents
are on, answers those IDs with a stand-in row (no content tags, no node graph, no message IDs) and
shows the server's own text: the title from the journal row, the briefing from the agent's
`GetMissionBriefingInfo`. Stock IDs, and any ID the client does have, are left alone, and
`dispose()` restores every patched name.

It patches `evemissions.client.data.get_mission` (and every loaded module that imported it by
name), `evemissions.client.mission.Mission` (a mission looked up before install),
`jobboard.client.features.agent_missions` (`AgentMissionsJobProvider._construct_job`,
`AgentMissionJob.title` and `description`) and `missions.client.active_agent_mission`
(`ActiveAgentMission.mission_name`). A fleet member's LU mission shows the title
`Living Universe mission` and no briefing. It connects every 250 ms (24 tries) rather than every
1.5 s, so it is in place before the job board fills; an error raised before then is not undone.

| File | Role |
| --- | --- |
| `server/src/_secondary/luMissionsClient/server.js` | Registers the service and the module when LU missions are on |
| `server/src/_secondary/luMissionsClient/service.js` | `ClientReady` RPC and module definition |
| `server/src/_secondary/luMissionsClient/client/missions.py` | The client module |
| `server/tests/luMissionsClient.test.js` | Runs the module against fake client modules (`helpers/luMissionsClient/missions_run.py`) and the service |

## How it was verified

The RTS layer was checked on 2026-10-19 in the retail client (build 3396210), driven by
gridcheck on the starter world at 1278x1181. Hirelings and crews were switched on, with two
Venture Crews and a Frigate Escort Wing hired at Amarr VIII.

- **Seen on screen.**
  - `/lucommand` opened the map with the layer and made the map the active window.
  - The top strip, the roster and the command card, docked and in space. In space the card
    sat above the flight HUD.
  - Badges under Amarr.
  - A crew in transit to Hedion: its route, chevron, destination ring and ETA.
  - The alerts "arrived at Hedion" and "hostiles on grid", from the poll diff.
  - The target panel with belts by planet and taken belts.
  - The hire drawer.
  - Hedion expanded with Enter, and the breadcrumb.
  - The live grid view of a mining crew: lasers on rocks, an empty grid, then five
    pirates spawned with `/npc`, with the readout, the threat list and the crew ships'
    S/A/H bars.
  - The simulated grid view of a virtual crew, labelled so.
- **Run in the client by its own key input** (`client_key`): `1` selected crew 1, Tab
  cycled, `M` started a mine order, `G` opened the grid view. Escape collapsed an expanded
  system.
- **Run through the real map objects, not a real mouse.**
  - Right-clicking a system through `GetMenuForObjectID`: a mining crew in space stood
    down and flew to Hedion III; the escort wing escorted in the pilot's system. The stock
    menu came back (18 entries) where the wing has no order.
  - Right-clicking a belt in an expanded system through `MarkerSpaceObject.GetMenu`: the
    crew went to that belt.
  - Mine mode and a click through `SetSelectedMarker`: the order waited for the belts and
    went to the best free belt.
  - Hold-to-dismiss, with the dismiss replaced by a flag: letting go at 0.5 s cancelled
    it, and a full hold fired once.
  - Disposing the module removed the layer and put back every wrapped stock method.
  - No client exception came from LU code.
- **Not checked.**
  - Hover and right-click by a real mouse: gridcheck's pointer leaves the mouse at
    (-1, -1), so hover was set through `mapView.OnMarkerHovered`.
  - Alt + right-click: the client reads Alt from the real keyboard.
  - The Neocom button, still unseen: the fixed-button strip is collapsed in this client.
  - Hiring from the drawer: the pilot was in space.
  - Ore delivered today, which needs a full hold carried home.
  - "Under attack" and a crew retreating: the employer's ship was on grid, so the crew held.
  - Label changes on screen: only the wrap's output was read.
  - The 2D map, the classic map, several clients on one account, and how the screen reads
    with ten crews.

The zoom view was checked on 2026-10-19 in the same client and world at 2504x1361, with
the module delivered deflated by a restarted server (v0.4.0):

- **Seen on screen.** Domain at region level with jumps, security colours, neighbours and
  badges; Hedion and its neighbours open, with crews split to their planets and jump lines
  from the gates; Amarr open with orbits, numerals, counts and gate labels; a crew in transit
  on the gate-to-gate line with its route and ETA; the breadcrumb.
- **Run by the client's own keys.** `V` left the view and restored the stock scene, `V`
  entered again, `1` selected a crew, Enter flew into its system.
- **Run through the view's handlers, not a real mouse.** `/lucommand view` through the slash
  service, on a closed map; right-click on Hedion V sent crew 1 to belt 2 (belt 1 was crew 2's);
  right-click on Amarr sent crew 2 to its best free belt; the stock menu with no crew selected;
  Esc through system, selection and exit; wheel in and wheel out past the region.
- **Not checked.** A real mouse (hover, drag, wheel, double-click, right-click), the morph
  as motion (only its end state was captured), Alt + right-click, the 2D map (the view says to
  switch to 3D), DPI scaling other than 1.0, another region loaded from a far crew, and the
  frame rate with the window focused.

The planet and grid levels were checked on 2026-10-19 in the same client and world at
2504x1361, the module delivered at login by a restarted server (v0.5.0), with crew 1 mining
live in the pilot's system (Hedion V - Belt 2) and crew 2 virtual in Amarr (Amarr II - Belt 1):

- **Seen on screen.** Hedion V opened into its 15 moons, 4 belts and the Court Chamberlain
  Bureau, with crew 1's badge ringed on Belt 2. At the mockup's framing Belt 4 sat under the
  command card; planets and grids are now framed wider, and Belt 4 was then checked on screen. Crew 1's live grid: its Ventures with lasers on
  the belt's rocks, the range rings and LIVE. Crew 2's simulated grid: its seeded hulls, rocks
  and 17 LU flights pinned to the rim with their distances, SIMULATED, and the readout.
- **Run by the client's own keys.** `1` then `G` flew into crew 1's grid; `G` again went up
  to Hedion V.
- **Run through the view's handlers, not a real mouse.** `OpenGrid` flew into crew 2's grid in
  another system. Esc went grid, planet, system, region, then dropped the selection. The wheel,
  with the cursor point set on Belt 2, went region, system, planet, grid, held at the grid
  floor, and wheeling out left the view. Right-click on crew 2's home station issued Go home
  with no menu (the order was caught before it reached the server); another station opened the
  client's 13-entry menu.
- **Not checked.** A real mouse; a grid with hostiles on it; a gate grid with something on it,
  which no crew is anchored to; docked crews' empty discs; and a crew at the sun falling back
  to the grid view.

LU Command moved into the zoom view alone, and the wheel stopped leaving it, on 2026-10-20
(v0.6.0). The combined client source was parsed and checked for undefined names; it has not
been run in a client yet.

The map tearing at grid zoom was fixed on 2026-10-20 (v0.6.1) and checked in the same client
at 2504x1361 on crew 1's grid at Asakai VI - Belt 1. Wheeling in and out inside the grid
tore every sprite and label in the map into streaks, flickering as the view redrew. Window
captures were scored against a clean frame, several per setting, with the camera held still:

- **The cause.** One moon orbit tore the map on its own, at any position, off screen too:
  a full ring of radius 7,000 tore 5 of 5 frames, 6,000 none, and four rings of 5,000 none.
  The same radius-12,271 ring drawn as a 0.4 radian span tore none.
- **The fix.** `put_ring` draws only the arc inside the circle around the screen. Over ten
  zoom levels from the grid's opening to its floor, v0.6.0 tore 4 of 30 frames, all at zoom
  1.30 to 1.75 million px per light year; v0.6.1 tore none of 50, its longest arc 7,696 px.
- **Not checked.** Other window sizes and DPI scales, DX12, and why v0.6.0's full rings of
  radius 30,000 tore only some frames.

Ship orders and the map's new marks were checked on 2026-10-20 (v0.7.0) in the same client,
as a pilot in Asakai with a hired mining crew live on Belt 4:

- **Seen on screen.**
  - At system level: planet icons, station brackets, gate brackets with their security,
    and the YOU tag.
  - On the grid: the YOU tag on the pilot's own capsule. Ships showed their hull names
    only, with no doubled white names.
  - Zooming in to the 2 km floor.
  - The ship card with 2 and with 7 hulls selected, and hover cards on a hull and a rock.
- **Run through the view's handlers, with the cursor pinned.**
  - Box select picked 7 hulls and left out the hauler.
  - A click-issued move: the Hulk flew at 200 m/s to its mark.
  - A right-click on a Jaspet rock pinned both Hulks to it.
  - `Q` showed the move banner. `R` handed the hulls back. Esc dropped the selection.
  - The `ShipOrder` RPC answered with the per-reason skip text.
- **Not checked.** A real mouse; approach, orbit, stop and unload on screen (only in
  `crewShipOrders.test.js` and `crewShipOrdersTick.test.js`); orders during a retreat; and
  the hover card at its final 280 px width (the running client had the 250 px build).

The v0.8.0 changes (no top strip or target panel, Shift-drag boxes, the badge's frame, the
YOU tag kept off badges, and the planet and moon art) were checked on 2026-10-20 without a
client. The joined source passed pyflakes. The art was rendered under CPython 3.13 and
looked at as a composite sheet. `you_tag_spot`, `art_light` and `art_kind` were run on
sample values. Nothing of it has been seen in the client yet.

The cluster level (v0.9.0) was checked on 2026-10-20 in the same client at 2504x1361, docked
in Manifest (Exordium), the module re-evaluated in the client and four crews injected into
the layer's state (two in Domain, one under attack in The Forge, one docked in Heimatar, one
in transit from Amarr to Jita):

- **Seen on screen.** Exordium at region level on the schematic, with the YOU tag and the
  Genesis pill; the 70 tiles and 161 links at cluster level, Exordium's tile gold with "You
  are here"; Domain opened with 7 pills; the crews' badges on their tiles, The Forge's red
  corner and "Under attack · 3 hostile"; the transit crew's route through the Kador pill
  with "ETA 10m 40s · Jita"; The Forge's hover card.
- **Run through the view's handlers, with the cursor pinned.** Double-click on the Domain
  tile; a pan from Domain into Kador cross-faded and dropped the old region; 12 wheel notches
  out went region to cluster and 12 in came back to Domain; Esc went region, cluster, dropped
  the selection, then returned to the stock map; `ToggleZoom` (`V`) left and re-entered the
  view. No client exception came from LU code.
- **Off the client.** The cluster helpers (`nearest`, `pick`, `open_f`, `jumps_to_region`,
  `tile_alpha`, `pill_spot`) were run under Python 3 against the SDE; `nearest` matched a
  brute-force search on 2,000 points. The joined source passed pyflakes.
- **Not checked.** A real mouse; real hired crews; other window sizes and DPI scales; and
  the 2D map, which the view still refuses even though the schematic would now let it take
  over exactly.

The galaxy (v0.10.0) was checked on 2026-10-20 in the same client at 2504x1361, docked in
Manifest (Exordium), with the module re-evaluated in the client and one real hired crew, a
Venture crew ordered to a belt in Perimeter, 12 jumps out:

- **Seen on screen.** Every system and gate at cluster level, with Exordium in security
  colours under "You are here". The crew's badge and "1 crew · in transit" sat on Exordium's
  name. Once the crew crossed into Genesis, Genesis was coloured too, with the crew's badge and
  route on it. The Forge opened over the faint galaxy, with its pills.
- **Run through the view's handlers, with the cursor pinned.** Double-click on Domain's name
  opened Domain. Esc went region, cluster, then stopped. Leaving for the stock map and
  `/lucommand` again brought the galaxy back after the handover. No client exception came
  from LU code.
- **Not checked.** A real mouse; a client in the foreground at full frame rate; DPI scales
  above 100% (vertices are multiplied by `uicore.dpiScaling`, which was 1.0); and the look
  with the stretch at its 3x limit, which lasts only while a flight passes.

The links between regions (v0.10.1) were checked the same day in the same client:
`region_links` was run under CPython 3 against a dump of the client's galaxy, and no piece
crossed a third region's cells. The area around The Forge was then looked at on screen next
to the v0.10.0 screenshot. Rebuilds take 18 ms median (worst 20) over 40, at cluster level with
The Forge and Exordium active. One rebuild took 211 ms right after the module was
re-evaluated and did not come back. A full garbage collection is the likely cause, which
was not confirmed.

The v0.20.0 HUD and plates were checked on 2026-10-22 in the same client at 2560x1369, the map
docked full screen, with the module re-evaluated in the client. The world had one corp mining
op, Mining op 2, with miners and a hauler on Maurasi IX - Belt 1 and an escort wing on the
pilot:

- **Seen on screen.**
  - The top bar, the forces rail, the empty events feed, and the dock with nothing selected.
  - The dock with M2 Miners selected (Mine tagged CURRENT, the operation column) and with
    H2 Haulers selected.
  - The ship dock with two and with three hulls selected on the live grid, and the Mine
    banner with its button lit.
  - Mining op 2's plate below Maurasi at region level, below planet IX at system level (clear
    of the planet's labels), and as a row on The Forge's tile at cluster level, with the
    selected squad's unit tinted.
  - On the grid, the miners in amber with an `M2 ×1` tag on the unselected one and the
    selected ones named in a column. The readout without the snapshot line.
- **Run through the layer's handlers, not a real mouse.** `Select`, `OpenSystem`,
  `OpenGrid` and `FlyToCluster`, and the ship selection and mode set on the zoom view. No
  client exception came from LU Command.
- **Off the client.** The joined source passed pyflakes apart from the client's `sm` and
  `cfg` builtins and an unused `Fill` import that predates this change.
- **Not checked.** A real mouse (hover tints, clicks and hover cards on plate units); a
  combat op, so the combat dock, Engaged plates and red corners; several ops at one spot; a
  crew in transit; the feed with events in it; other window sizes and DPI scales. The
  plate below planet IX still touched the station label of planet VIII beside it.

The earlier star map extension still applies: crew markers inside an expanded system, and
the LU Command entry in the menu for any belt or system.
