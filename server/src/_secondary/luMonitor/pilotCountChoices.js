"use strict";

// The player Sandbox's "AI pilots living in your world" card (owner order 19 Nov 2026; plan internal-docs/briefs/PLAN-perf-scale-20261119.md
// section 4). EVERYTHING the owner may still change (the choices, the experimental marks, the memory model, the red line, the
// wording) is in this one file, so a decision on the open questions is an edit here and nothing else.
//
// The memory numbers are estimates until the 10k/15k/20k test worlds are measured: the 5,000 row is measured (3.5-4 GB running,
// 5.5-6 GB at start-up, ~4 GB/h written), the others follow the per-1,000 growth the planner derived (0.15 GB running, 0.25 GB at
// start-up, ~0.75 GB/h written) and are marked as estimates in the text the player reads.

const CHOICES = Object.freeze([
  Object.freeze({ value: 5000, measured: true, experimental: false }),
  Object.freeze({ value: 10000, measured: false, experimental: false }),
  Object.freeze({ value: 15000, measured: false, experimental: false }),
  Object.freeze({ value: 20000, measured: false, experimental: true }),
]);

// GB at 5,000 pilots and the growth per extra 1,000.
const MODEL = Object.freeze({
  baseThousands: 5,
  runningGB: 3.7, runningPerThousandGB: 0.15,
  startupGB: 5.8, startupPerThousandGB: 0.25,
  diskGBPerHour: 4, diskPerThousandGBPerHour: 0.75,
  // The warning turns red when the start-up memory needs more than this share of the machine's memory.
  redShareOfMemory: 0.7,
});

// Owner answer (Q3, 19 Nov): at the next restart the world grows OR shrinks to the chosen size, pilots added or removed evenly across
// factions and roles. The shrink code (Perf Resize) now exists, so the card says the owner's sentence; set this ONE constant to false to
// go back to the old 'lowering keeps the pilots already working' sentence if the shrink is ever pulled.
const SHRINK_AT_RESTART = true;   // flipped 19 Nov: the shrink code (Perf Resize 39a2e2b1) lands in the same bundle

const TEXT = Object.freeze({
  perThousand: "Each extra 1,000 pilots needs about 0.15 GB more memory while the server runs and about 0.25 GB more while it starts " +
    "(estimate). Starting a new world also takes longer. Your game client needs its own memory on top.",
  experimental: "Experimental: tested on big machines only. AI pilots may react more slowly.",
  existingWorld: SHRINK_AT_RESTART
    ? "At that start pilots are added or removed evenly across factions and roles; pilots that are busy finish their work first and leave at a later start."
    : "Raising adds new pilots; lowering keeps the pilots already working.",   // the card's own badge already says it applies at the next server start
});

const round1 = (value) => Math.round(value * 10 + 1e-9) / 10;   // the epsilon keeps x.x5 rounding up whatever the float says

function figures(choice) {
  const extra = choice.value / 1000 - MODEL.baseThousands;
  if (choice.measured) {
    return { running: "3.5-4 GB", startup: "5.5-6 GB", disk: "about 4 GB", startupGB: MODEL.startupGB };
  }
  const startupGB = MODEL.startupGB + MODEL.startupPerThousandGB * extra;
  return {
    running: "about " + round1(MODEL.runningGB + MODEL.runningPerThousandGB * extra) + " GB",
    startup: "about " + round1(startupGB) + " GB",
    disk: "about " + Math.round(MODEL.diskGBPerHour + MODEL.diskPerThousandGBPerHour * extra) + " GB",
    startupGB,
  };
}

/**
 * One row per choice for the card. `totalMemoryBytes` is os.totalmem(); a row is "red" when its start-up memory is over the red share of it.
 * Nothing here reads the world: the numbers come from the table above.
 */
function describeChoices(totalMemoryBytes) {
  const totalGB = Number(totalMemoryBytes) > 0 ? Number(totalMemoryBytes) / 1024 ** 3 : 0;
  return CHOICES.map((choice) => {
    const f = figures(choice);
    const red = totalGB > 0 && f.startupGB > totalGB * MODEL.redShareOfMemory;
    return {
      value: choice.value, estimate: !choice.measured, experimental: choice.experimental, level: red ? "red" : "ok",
      running: f.running, startup: f.startup, disk: f.disk,
      text: `${choice.value.toLocaleString("en-US")} pilots: memory ${f.running} while running, ${f.startup} at start-up, ${f.disk} written to disk per hour` +
        (choice.measured ? "." : " (estimates).") +
        (red ? ` This is more than ${Math.round(MODEL.redShareOfMemory * 100)}% of this computer's ${round1(totalGB)} GB.` : "") +
        (choice.experimental ? " " + TEXT.experimental : ""),
    };
  });
}

const playerValues = () => CHOICES.map((choice) => choice.value);

/**
 * The last resize, in one plain line (design resize-at-restart 2.3), from status.populationAllocation.migration.resize:
 *   shrink { kind, fromSize, toSize, leftAtStart, leavingLater }  grow { kind, fromSize, toSize, added }
 * Counts only: no flight, operation or blocker detail reaches a player. Null when there is nothing usable to say.
 */
function describeResize(resize) {
  if (!resize || typeof resize !== "object") return null;
  const count = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.trunc(Number(value)) : null);
  const n = (value) => value.toLocaleString("en-US");
  const from = count(resize.fromSize), to = count(resize.toSize);
  if (from === null || to === null) return null;
  const head = `World size ${n(from)} -> ${n(to)}: `;
  if (resize.kind === "shrink") {
    const left = count(resize.leftAtStart), later = count(resize.leavingLater), since = count(resize.leftLater) || 0;
    if (left === null) return null;
    // The record keeps leftAtStart (the resize start) and grows leftLater on later starts; the page cannot tell which start it is
    // reading on, so the line always says "the resize start".
    return head + `${n(left)} pilots left at the resize start` + (since ? `, ${n(since)} more since` : "") +
      (later ? `, ${n(later)} finish their work and leave at a later start.` : ".");
  }
  if (resize.kind === "grow") {
    const added = count(resize.added);
    return added === null ? null : head + `${n(added)} pilots added at the resize start.`;
  }
  return null;
}

module.exports = { CHOICES, MODEL, TEXT, SHRINK_AT_RESTART, describeChoices, describeResize, playerValues };
