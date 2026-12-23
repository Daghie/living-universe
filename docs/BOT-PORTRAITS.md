# Bot portraits

Every LU pilot wears one real CCP agent face, chosen once and kept for good.
Companion: [AGENT-LAYER.md](AGENT-LAYER.md), which covers the NPC pilots these portraits belong to.

## How a pilot gets its face

- **Pool.** `server/src/space/npc/ambientTraffic/livingPortraitAgentPool.json` lists the CCP agents
  that have a real portrait on `images.evetech.net`, grouped by `"gender/raceID"`. It ships with the
  release; nothing is read from the network or from the agent authority at run time. How it was made
  is written in the file (`madeBy`) and below.
- **Choice.** In the pilot's own gender and race group, the face worn by the fewest pilots goes first;
  ties go to a hash of the pilot ID. No group, no face, falls back to the gender group, then to the
  whole pool. A face is never a player's character: only agent IDs 3,000,000 to 3,899,999 are accepted.
- **Lock.** The choice is saved in the pilot identity (`portraitSourceCharacterID` plus
  `portraitLocked: true`). A locked face is never chosen again, whatever `portraitRevision` says, so a
  later release cannot re-roll it. Pilots saved by LU 1.0 never had a face shown (their stored source
  was one of eight stand-ins), so the release that first shows faces gives each of them one final face
  on first boot; after that they are locked like the rest.
- **Reuse.** A bucket with fewer faces than pilots repeats faces as evenly as it can: no face is worn a
  third time before every face is worn twice.

## How the image reaches the client

Images are served by a separate image process that has no pilots of its own. The game process sends it
the map `pilot ID -> agent face` at start and whenever pilots change
(`_secondary/image/server.js`, command `setPortraitSources`, read through the mod API
`livingUniversePilotDirectory`). The image process looks the face up in the CCP portrait files in
`_local/gameStore/images/Character/`.

The server also writes `assigned-portraits.json` in that folder: the agents whose faces pilots wear.

## Getting the pictures

Portraits are not shipped (they are CCP images), and LU has no download script of its own. Any
downloader can fill `_local/gameStore/images/Character/` with `<agentID>_512.jpg` files; the list of
faces to fetch is `assigned-portraits.json` in that folder, written once the server has loaded its
pilots. Two ways:

- The NPC portrait tool in the install, `tools/Maintenance/GetNpcPortraits.bat --sizes 512` (or
  `node tools/Maintenance/download-npc-portraits.js --sizes 512`): every NPC agent, so every pilot face.
- A separate standalone tool, not part of LU, that fetches only the faces in the list.

Without the pictures the pilots show the placeholder.

## How the pool file was made

One probe, run once on a host machine (outside the repository): every CCP agent from the agent
authority (IDs 3,000,000 to 3,899,999) was requested once at 32 px from `images.evetech.net` with at
most 4 requests at a time and the user agent `lu-portrait-probe`. A face whose picture has the same
MD5 as the image server's default image (what it returns for character 1) is a placeholder and is not
listed. A second rule was applied to the probe's output (by hand, from its per-agent MD5 list): faces whose picture
is shared by several agents (two groups of 12 agents with the same MD5) are not listed either, so no two pilots
can wear the same picture by accident. The counts are in the file. A new probe only needs to run when CCP adds agents.

## Pilots that appear after the download

A download covers the faces listed when it runs. A pilot created later (world growth, a new recruit, a new
hireling) shows the placeholder until the download is run again; its face is already chosen and never changes.
Industrial hirelings and crew keep their face on their own contract row, like every other pilot.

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
| Download the pictures | Minutes, no code | Real faces on every bot |
| Gender + faction buckets | A few hours, one LU file | Portraits stop contradicting the profile beside them |
| Role-flavoured sets from `divisionID` / `level` | On top of the above | Miners look like miners; the division-to-role mapping is guesswork |
| Activity-driven swapping | Blocked on the cache test | Possibly nothing — see above |

If the cache test comes back "never refetches", the nearest thing that works is portraits **fixed
per pilot but chosen to suit the role**. Those cache perfectly because they never change. Live job
state already has a text channel: the pilot's `title` ("Independent Mining Pilot",
`ROLE_TITLES` at `livingUniversePilotDirectory.js:40`).
