# LU world migration steps

Ordered world-data steps for `tools/lu-update/worldLevel.js` (update framework, package P4).
Two steps ship: `0001-world-continuity-baseline.js` (level 1) and `0002-evejs-261223-store.js` (level 2), so the code's world-data level is 2. Never edit a shipped step; its sha256 is a receipt in every world (`worldLevel.js` `verifyAppliedSteps`).

A step is `NNNN-name.js` (four digits, run in number order):

```js
module.exports = {
  level: 1,                    // world-data level this step belongs to; never lower than the step before
  description: "What it changes, in one line",
  check(db) { return { ok: true }; },  // read-only precondition; { ok: false, reason } stops the run
  apply(db) { /* runs in one transaction with the step record */ },
};
```

A step that rewrites saved rows without changing what they mean (another JSON spelling, another row order, the pilots in
another storage form) must say so with `preservation: ["livingUniverseV6"]`. Without it every saved row must come out of the
step exactly as it went in, or the run is undone (`continuityAudit.js`, `exactRows`). With it `migrate` compares meaning
instead, which reads the world about three times as often and much more slowly.

`db` is a `node:sqlite` `DatabaseSync`. Write a step only when a start-time migration is not safe
enough. Operator notes: [docs/LU-UPDATE-STAMP.md](../../../docs/LU-UPDATE-STAMP.md).
