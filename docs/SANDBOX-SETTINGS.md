# Sandbox settings (owner multipliers)

Four server settings an owner can change to make the sandbox easier or harder. The player LU
Monitor's **Sandbox options** tab reads and changes them through the normal config manager
(`server/src/config`); none of them adds per-tick work. The tab refuses a value outside the
range below (it never clamps); there skill training is limited to 0.01-1000, the range its live
control applies, and industry and science time to 0.1-100 (the file and Debug still accept any value
above 0).

| Setting | Default | Allowed | File and path | Environment override |
|---|---|---|---|---|
| `skillTrainingSpeed` | 1 | above 0 | `config/gameplay.json` `skills.skillTrainingSpeed` | `EVEJS_SKILL_TRAINING_SPEED` |
| `newCharacterStartingIsk` | 2,000,000 | 0 to 1e12 | `config/gameplay.json` `characters.newCharacterStartingIsk` | `EVEJS_NEW_CHARACTER_STARTING_ISK` |
| `sandboxRatLootChanceMultiplier` | 1 | 0.5 to 5 | `config/gameplay.json` `sandbox.sandboxRatLootChanceMultiplier` | `EVEJS_SANDBOX_RAT_LOOT_CHANCE_MULTIPLIER` |
| `industryJobSpeedMultiplier` | 1 | above 0 | `config/mining.json` `industry.industryJobSpeedMultiplier` | `EVEJS_INDUSTRY_JOB_SPEED_MULTIPLIER` |

The schema rejects out-of-range values when saved. Code reads clamp as well, so a hand-edited
value cannot go outside the range. Restart the server after editing a file.

## New character ISK

New characters start with 2,000,000 ISK (the wallet and its first journal line). Existing
characters are untouched. Reader: `getNewCharacterStartingIsk` in `charService.js`.

## EveJS gas sites

`livingUniverseEvejsGasSystemsPercent` and `livingUniverseEvejsWormholeGasSystemsPercent` (25 each, in `config/xeve.json` or the LU Monitor's Sandbox view): the percent of
known-space and of wormhole systems that have one of EveJS's own gas sites; 100 is plain EveJS. No restart needed: a
system follows when a ship next enters it, and an open site stays until it is empty or its time is up. Living
Universe's own gas sites do not change (`evejsGasShare.js`).

## Rat loot chance

Multiplies the chance that a **rat wreck** drops loot, capped at 100% per chance. 1 is today's
behaviour. Rats are belt rats and the pirates placed in sites, dungeons and missions; player
wrecks, Living Universe AI pilot wrecks and other NPCs (CONCORD, customs, traffic) are
excluded (`ratLootChance.js`, `isRatWreckSource`). What scales:

- the loot table's drop chance (`1 - emptyChance` on rule tables; below 1, tables that always drop
  get a drop roll equal to the multiplier; above 1 they are already certain);
- the fitted-module drop chance (50% by default);
- NPC blueprint-source drop chances.

At 2 or more every fitted module of a Living Universe pilot's ship drops (50% x 2 = 100%; EveJS rats carry no
fitted drops), and at 5 NPC blueprint copies
almost always drop, so high values add noticeably to player income.

Required drops stay certain. Only wrecks created after the change are affected.

## Industry and science job time

`industryJobSpeedMultiplier` already existed and applies to manufacturing, research, copying,
invention and reactions for player jobs (it is advertised in the facility modifiers the client
and server both use). 2 = half the duration, 0.5 = twice the duration. A change made in the
player Monitor's Sandbox options (#529) also re-times jobs already running or paused: the time each
has left is multiplied by old speed / new speed (`industryRuntimeState.retimeInstalledIndustryJobs`),
its start date stays, and the client gets the normal job update. A change in the config file,
the ConfigEditor or an environment variable applies only to jobs installed afterwards.
The Monitor re-time assumes running jobs follow the speed now saved: after a config-file change
and a restart, a later Monitor change scales them by saved / new, so they match neither speed. Living Universe corporation and AI factory timing
(`playerCorpIdleManufacturing`) does not use this path and is unchanged. The LU faction
factory timer is `livingEconomyIndustryTimeScale`; it is separate and unaffected.
