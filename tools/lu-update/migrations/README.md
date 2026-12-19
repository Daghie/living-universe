# LU world migration steps

Ordered world-data steps for `tools/lu-update/worldLevel.js` (update framework, package P4).
One step ships: `0001-world-continuity-baseline.js` (level 1), so the code's world-data level is 1. Never edit a shipped step; its sha256 is a receipt in every world (`worldLevel.js` `verifyAppliedSteps`).

A step is `NNNN-name.js` (four digits, run in number order):

```js
module.exports = {
  level: 1,                    // world-data level this step belongs to; never lower than the step before
  description: "What it changes, in one line",
  check(db) { return { ok: true }; },  // read-only precondition; { ok: false, reason } stops the run
  apply(db) { /* runs in one transaction with the step record */ },
};
```

`db` is a `node:sqlite` `DatabaseSync`. Write a step only when a start-time migration is not safe
enough. Operator notes: [docs/LU-UPDATE-STAMP.md](../../../docs/LU-UPDATE-STAMP.md).
