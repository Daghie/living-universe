# Skills and training

How skills work for you, for the galaxy's AI pilots, and for members recruited into your corporation. They are three separate systems.

For files and code, see the [technical page](../technical/24-fitting-and-skills.md).

## Your own training

**The normal queue.** Queue skills in level order, after their prerequisites. Training continues while you are offline. Pausing stops it, and finishing a level moves on to the next. Clone limits and account training slots still apply.

**Changing the speed.** The server owner can change everyone's training speed in LU Monitor.
1. Open **Sandbox**, then the **Skill training** card (moved there from Server in b21).
2. Pick 1x, 2x, 5x, 10x, 25x, 50x or 100x, or type a positive number.
3. Press **Apply**. The result shows the speed now active.

The normal speed is 1x. Typed values are held between 0.01x and 1000x. A stopped server cannot accept changes. The chosen speed survives a server restart.

**What a speed change does.**
- Progress already earned stays earned. Active queues, including offline characters, first bank their time at the old speed.
- Remaining time and finish times are then worked out at the new speed.
- Paused queues stay paused.
- Recruited members of your corporation also bank their time at the old speed first, even if nobody opened their roster (since b21, installed 7 Nov 2026).
- Skill points needed for a level do not change, and missing prerequisites are not granted.
- Repeated changes do not create free skill points. Rounding only ever goes down.

**If the skill window looks wrong.** Online characters are told about the change, and the learning attributes shown scale with the speed so that time estimates match. If the display stays stale, relog. This has not been checked on a live client.

**If Apply is refused.** Bad values or a storage problem can refuse the change. If the speed is also set by an environment override or in either settings profile file, the control is locked and Apply is refused with a message naming that source; remove that override first. Always read the active speed afterwards, because a late failure can happen after the new speed was already saved. A refresh warning means the save worked but a client update did not.

**Buying skillbooks.** Since b20.2 (installed 7 Nov 2026), the market sells every skillbook that NPCs sell in real EVE, at the same stations and prices. The 57 skillbooks NPCs never sell are not on the market. See [market](23-market.md).

**Plans and injectors.** Personal and corporation skill plans store goals, separately from the running queue. Expert systems and injector records also have their own saved state.

**Extractors and injectors.**
- You can extract skill points only above 5,000,000. The first 5 million cannot be extracted, and you need at least 5,500,000 to extract one bucket of 500,000.
- A Large Skill Injector gives 500,000 skill points if you have under 5 million, 400,000 up to 50 million, 300,000 up to 80 million, and 150,000 above that.
- A Small Skill Injector gives one fifth of those amounts: 100,000, 80,000, 60,000 and 30,000.

**No activity skill points.** Fighting, mining or travel do not earn skill points.

## The galaxy's AI pilots

- Each pilot gets one of four grades: 20% entry, 40% competent, 30% experienced, 10% specialist.
- The grade picks which hull they may fly. Their actual skills come from that ship's fit and its prerequisites.
- Authored fits give pilots at least level IV in required skills, and most support skills at level V. Imported fits keep their own reviewed skill levels.
- A pilot with a backup fit keeps the skills for both ships.
- AI pilots were not found to train over time or move up grades on their own.

## Members in your corporation

- They train the corporation's own skill plans (`[Auto Corp]` plans) in step order, prerequisites first. While the corporation has no plan for them, their training clock waits.
- They learn at the normal Omega rate, scaled by the server's training speed.
- Progress is worked out when a member is read or changed, so you do not need to keep the roster open.
- When every plan is done there is nothing left to train.

See [AI pilots and corporations](11-ai-pilots-and-corporations.md).

## Compared with real EVE

**Same**
- Skills limit equipment and improve performance.
- Your skills train over time, including while offline.
- Skill-point amounts per level follow a rank-and-level formula.

**Different**
- The server owner can change everyone's training speed.
- AI pilots have a fixed mix of grades instead of a live queue.
- Corporation members follow the ladders their corporation sets with saved fits and skill plans.

**Missing**
- Skill points for activity.
- A general training queue for the galaxy's AI pilots.

## Numbers

| What | Value |
| --- | --- |
| Normal training speed | 1x |
| Allowed speed | 0.01x to 1000x |
| Training rate | (primary attribute + secondary ÷ 2) × clone rate × server speed, per minute |
| Clone rate | Omega 1, Alpha 0.5 |
| Starting attributes | 20 each, before implants and boosters |
| Queue limit | 150 entries, 10 years projected |
| Alpha training limit | 5 million skill points, plus clone skill-level caps |
| Account training slots | 1, plus any extra unexpired slots |
| Skill plans | 10 personal, 100 corporation, each up to 150 skills and 5 milestones |
| Extraction | only above 5 million skill points, minimum 5.5 million for one 500,000 bucket |
| Large injector | 500,000 / 400,000 / 300,000 / 150,000 skill points at under 5 / 50 / 80 million / above |

## Known gaps

- **Very small rounding:** pausing or changing attributes can differ by less than one skill point from a speed change.

## Not confirmed

**Unverified:** what the client's skill window shows after a speed change, and the settings in any installed world. No game session was run for this page. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only.

## See also

- [Fitting](24-fitting.md)
- [AI pilots and corporations](11-ai-pilots-and-corporations.md)
- [Real EVE primer](00-EVE-Online-primer.md)
