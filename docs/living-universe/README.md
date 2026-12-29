# Living Universe encyclopedia

Everything Living Universe (LU) does, written for two readers.

- **People** can start with [Your first days in a Living Universe](guide/02-first-days.md), [what LU adds](guide/01-LU-overview.md), or the [real EVE primer](guide/00-EVE-Online-primer.md).
- **Agents:** start at [technical/90-file-index.md](technical/90-file-index.md). Files, functions, settings, tests and specs.

Matching pages have the same number in both sets, and each links to its partner. Changes are listed in the [CHANGELOG](CHANGELOG.md).

**Status:** this is the record of what LU has implemented and shipped. It describes only what exists now, including known bugs and limits as current behaviour. Nothing planned or in progress is described here; a feature is added once it is implemented. It is kept current after every merged change, and stays focused: only what exists and what was added or changed, with no duplication.

**Checked so far (6 Nov 2026):** specialists read the code for each area and claims were spot-checked; three audits re-checked the pages; selected unit tests ran headless. World-lane tests, Gridcheck scenarios and anything only the game client shows have not been run, so those claims stay marked **unverified**.

**This tree:** EveJS 261223.2 (LU 1.0.3; [record](../changelog/evejs-261223.2.md)).

**Base game of the installed build:** EveJS 261130.2 since the port onto that release (LU 261205.1, installed 5 Dec 2026 in a new folder). The port record is [docs/changelog/evejs-261130.2.md](../changelog/evejs-261130.2.md). Before it: EveJS 261126.2 (installed 1 Dec 2026; [record](../changelog/evejs-261126.2.md)) and EveJS 261115.2 (PR #512, installed 16 Nov 2026; [record](../changelog/evejs-261115.2.md)); builds up to bundle 23 ran EveJS 261108.1.

**Rule:** if code and docs disagree, the code wins. Anything not confirmed is marked **unverified**.

## Progress

| # | Area | Guide | Technical | Specialist | State |
| ---: | --- | --- | --- | --- | --- |
| 00 | Real EVE primer | [done](guide/00-EVE-Online-primer.md) | n/a | Docs Orchestrator | done |
| 01 | LU overview | [done](guide/01-LU-overview.md) | n/a | Docs Orchestrator | done |
| 02 | Your first days in a Living Universe | [done](guide/02-first-days.md) | n/a | Docs Orchestrator | done |
| 10 | Factions and territory | [done](guide/10-factions-and-territory.md) | [done](technical/10-factions-and-pilots.md) | LU Logic | done |
| 11 | AI pilots and corporations | [done](guide/11-ai-pilots-and-corporations.md) | [shared with 10](technical/10-factions-and-pilots.md) | LU Logic | done |
| 20 | Industry | [done](guide/20-industry.md) | [done](technical/20-industry.md) | LU Industry | done |
| 21 | Mining | [done](guide/21-mining.md) | [done](technical/21-mining.md) | LU Mining | done |
| 22 | Hauling and logistics | [done](guide/22-hauling-and-logistics.md) | [done](technical/22-hauling-and-logistics.md) | LU Logistics | done |
| 23 | Market | [done](guide/23-market.md) | [done](technical/23-market.md) | LU Market | done |
| 24 | Fitting | [done](guide/24-fitting.md) | [done](technical/24-fitting-and-skills.md) | LU Fits | done |
| 25 | Skills and training | [done](guide/25-skills-and-training.md) | [shared with 24](technical/24-fitting-and-skills.md) | LU Fits | done |
| 30 | Combat | [done](guide/30-combat.md) | [done](technical/30-combat-and-losses.md) | LU Fights (docs copy) | done |
| 31 | Combat pilots, protection, police | [done](guide/31-combat-pilots-protection-and-police.md) | [done](technical/31-combat-pilots-and-pirates.md) | LU Combat Pilot Logic (docs copy) | done |
| 32 | Pirates | [done](guide/32-pirates.md) | [shared with 31](technical/31-combat-pilots-and-pirates.md) | LU Combat Pilot Logic (docs copy) | done |
| 33 | Capsules and losses | [done](guide/33-capsules-and-losses.md) | [shared with 30](technical/30-combat-and-losses.md) | LU Fights (docs copy) | done |
| 40 | Flight, warp and travel | [done](guide/40-flight-warp-and-travel.md) | [done](technical/40-flight-and-hired-crews.md) | LU Industry Pilot Logic | done |
| 41 | Hired crews | [done](guide/41-hired-crews.md) | [shared with 40](technical/40-flight-and-hired-crews.md) | LU Industry Pilot Logic | done |
| 50 | LU Monitor and in-game panels | [done](guide/50-lu-monitor.md) | [done](technical/50-lu-monitor.md) | LU Monitor | done |
| 60 | Performance and scheduling | [done](guide/60-performance-and-scheduling.md) | [done](technical/60-performance-and-saves.md) | LU Performance (docs copy) | done |
| 61 | Saves and world reset | [done](guide/61-saves-and-world-reset.md) | [shared with 60](technical/60-performance-and-saves.md) | LU Performance (docs copy) | done |
| 70 | Test tools and Gridcheck | n/a | [done](technical/70-test-tools.md) | LU Test Tools Docs (read-only copy) | done, 21 values sampled in the second pass, 2 line cites fixed |
| 71 | Install and updates | [done](guide/71-install-and-updates.md) | [done](technical/71-install-and-updates.md) | LU Installer Docs (read-only copy) | done |
| 80 | Other features (live events, other changes) | [done](guide/80-other-features.md) | [done](technical/80-other-features.md) | LU Other Docs | done |
| 90 | File index | n/a | [generated](technical/90-file-index.md) | script plus specialists | 3,622 files, 1,797 specialist-verified, rest from file headers or not yet described |
| 95 | Glossary | [done](guide/95-glossary.md) | n/a | Docs Orchestrator | done |

## Notes on sources

- Technical pages were assembled from specialists' reports, which stay with the team's working notes, as do the index generator and page assembler. Mentions of `internal-docs/...` point at those notes, not at files in this repo.
- `<repo>` in commands means the root of this repository.
