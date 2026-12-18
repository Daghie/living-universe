# Bot portraits

**Every LU bot shows the `hi.jpg` placeholder because no portrait files were ever downloaded into
this tree — not because portrait selection is broken.** The selection machinery is finished and
wired. Fixing the placeholders is a script run, not a code change.

Read statically against the play tree (then `prod/`, now `main/`) on 2026-08-21. Nothing here was verified at runtime;
the one runtime question that matters is [open](#the-open-question-does-the-client-ever-refetch).
Companion: [AGENT-LAYER.md](AGENT-LAYER.md), which covers the NPC pilots these portraits belong to.

## What already works

Each LU pilot carries a `portraitSourceCharacterID` pointing at a **real EVE agent**, assigned in
`buildStablePilotIdentity`
(`server/src/space/npc/ambientTraffic/livingUniversePilotDirectory.js:276`) and guarded by
`PILOT_PORTRAIT_REVISION` so the assignment is stable across reboots.

The image resolver already prefers that agent's portrait over the fallback:

```
resolveCharacterImagePath(characterID, size, extension)   # imageRequestResolver.js:67
  -> getPortraitSourceCharacterID(characterID)
  -> findCharacterPortraitPath(portraitSourceCharacterID, size)   # if the file exists
  -> findCharacterPortraitPath(characterID, size)                 # player uploads
  -> hi.jpg / DEFAULT_CHARACTER_PORTRAIT_PATH                     # what you are seeing
```

`server/src/_secondary/image/generated/agents/manifest.json` (18 MB) lists **10,879 unique agent
IDs** across sizes 64/128/256/512, with the CCP source URL for each.

## Why the placeholders

The manifest points at `server/src/_secondary/image/generated/Character/`. **That directory does
not exist.** The only portraits on disk are the six sizes of one player character under
`_local/gameStore/images/Character/`. So `findCharacterPortraitPath` misses for every bot and the
resolver falls through to `hi.jpg` 100% of the time.

The fix is `node server/scripts/syncLivingUniversePortraits.js` — ~400 fetches (the configured
`livingUniversePopulationSize` in `config/xeve.json`) from `images.evetech.net` at concurrency 12.
It writes to `_local/gameStore/images/Character/`, which is **generated and not in git**, so each
tree needs its own run.

## Selection ignores role, faction and gender

Assignment is round-robin by actor number:

```js
portraitPool[zeroBased % portraitPool.length]   // livingUniversePilotDirectory.js:279
```

Pilots do get a `gender` (`zeroBased % 2`, line 246), and the portrait pick never consults it — so
**roughly half the population has a face that contradicts its name and profile.** That is the
largest visible-quality defect, and it is unrelated to role flavouring.

The metadata to fix it is already local. `_local/gameStore/data/agentAuthority/data.json` carries
`gender`, `factionID`, `corporationID`, `divisionID` and `level` for **10,941 agents**:

```json
"3008416": { "agentID": 3008416, "ownerName": "Antaken Kamola", "gender": 0,
              "agentTypeID": 2, "divisionID": 22, "level": 1,
              "corporationID": 1000002, "factionID": 500001 }
```

So gender- and faction-matched buckets need no new data sourcing. Shape of the change:

1. Index the agent records by `(gender, factionID)` in `livingUniversePilotDirectory.js`.
2. Pick from the bucket matching the pilot instead of round-robin.
3. Bump `PILOT_PORTRAIT_REVISION` to 2 so existing pilots re-roll on next boot.

**One complication that is not free.** `syncLivingUniversePortraits.js:79` downloads
`loadPortraitAgentPool().slice(0, count)` — the *first* N pool IDs, not the ones actually assigned.
Once picks spread across all 10,879 agents, the script has to be fed the assigned set or you get
fresh placeholders. That is a real change to the script, not a footnote.

`livingUniversePilotDirectory.js` is an LU-owned file (it ships in
`packaging/patches/files/`), so editing it carries **no stock-EveJS port cost**.

## Activity-driven portraits (a pickaxe while mining)

The idea: swap a bot's portrait to reflect what it is currently doing.

**The server half is already dynamic and costs almost nothing.** `resolveCharacterImagePath` runs
per HTTP request — it is a function, not a static file map. Making it consult the pilot's current
task and return a different image is a handful of lines.

**The client half is where it dies, in two layers.**

### The open question: does the client ever refetch?

The image edge sends `Cache-Control: public, max-age=300`
(`server/src/edge/image/imageEdgeProcess.worker.js:44`). If the V24 client honours it, a portrait
can change on a five-minute lag. If instead it writes portraits into its own on-disk cache keyed by
character ID and size — which is plausible and would match how the client treats other static
assets — the image never changes for the life of the install.

**This is unverified and it decides the whole feature.** The client URL comes from
`imageserverurl` in `services/machoNet/globalConfig.js:51`.

**Test, ~10 minutes.** With the server up and a bot visible in Local, overwrite that one pilot's
portrait file on disk and watch whether the client picks it up: immediately, after five minutes, on
undock, or never.

### Redraw, even if the cache cooperates

The Local member list only requests a portrait when it **builds a row**. A pilot already sitting in
your Local will not repaint because a file changed underneath it — you would see the new image on
session change, undock, or when they leave and re-enter the system. Best realistic behaviour: the
portrait shows the job the bot had when you first saw it.

### Presentation

That widget is a 32 px portrait frame with a name beside it, and the same image is shown at 256 and
512 in the info window. An icon in a face slot reads as a missing asset, not a status indicator.

## Recommendation

| Tier | Work | Buys |
| --- | --- | --- |
| Run the sync | Minutes, no code | Real faces on every bot |
| Gender + faction buckets, and fix the sync script's ID set | A few hours, one LU file + one script | Portraits stop contradicting the profile beside them |
| Role-flavoured sets from `divisionID` / `level` | On top of the above | Miners look like miners; the division-to-role mapping is guesswork |
| Activity-driven swapping | Blocked on the cache test | Possibly nothing — see above |

If the cache test comes back "never refetches", the nearest thing that works is portraits **fixed
per pilot but chosen to suit the role**. Those cache perfectly because they never change. Live job
state already has a text channel: the pilot's `title` ("Independent Mining Pilot",
`ROLE_TITLES` at `livingUniversePilotDirectory.js:40`).
