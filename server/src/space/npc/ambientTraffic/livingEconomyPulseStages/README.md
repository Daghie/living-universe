# The economy pulse, one file per stage

Each `.js` file here is one stage of `livingEconomyRuntime.runPulse`, which used to be a single
187-line function holding all 23 as string literals.

## The shape of a stage

```js
module.exports = {
  id: "stockRefresh",        // the name the work budget times it under; do not rename lightly
  order: 20,                 // place in the pulse; the authority, not the filename
  requires: ["readPilotStock"],   // port members, checked when the stage registers
  consumes: [],              // values earlier stages produced
  produces: ["stockMap"],    // values later stages may consume
  async run({ port, pass, nowMs, livingState, workBudget }) {
    pass.set("stockMap", await port.readPilotStock(workBudget, nowMs));
  },
};
```

- **`order` is the authority.** The numeric filename prefix is a reading aid so the directory lists
  in pulse order; a guard test asserts the two agree, so renaming a file cannot silently move a
  stage. Orders are spaced by ten, which is room for a new stage between any two existing ones —
  manufacturing being the reason that room is there.

  **That last sentence stopped being true once, and how is worth knowing.** Manufacturing arrived
  as seven stages, spent the whole gap between 140 and 150, and went fractional: 145, 146, 147,
  148, **148.5**, 149, **149.5** — with one file prefixed `149-` carrying order 149.5 while the
  stage at order 149 was prefixed `14-`. Seven files shared that `14-` prefix, so the rule an
  author actually had to satisfy was "pick a fractional order **and** a filename whose alphabetical
  tail sorts into the matching slot", which nothing wrote down. The seven are one stage now
  (a stage with its steps in a pipeline module one directory up). Orders are spaced by ten where
  possible; clusters use the free numbers in between (for example 211-217). The file prefix is a reading aid only. **A cluster that wants seven steps
  wants one stage and a pipeline module beside this directory, not seven orders.**
- **`requires` names port members, not modules.** A stage imports nothing from
  `livingEconomyRuntime`; everything arrives on the frozen `port`. That is deliberate: the stage
  bodies call the runtime's *private* functions, and exporting those so a stage file could require
  them would re-widen an interface that was just narrowed by 61 symbols. The registry checks every
  `requires` key against the real port when the stage registers, which is what removed the 83
  `typeof x === "function"` guards this cluster used to carry.
- **`consumes` and `produces` are checked at registration.** A stage that reads a value no earlier
  stage produces is a require-time throw naming both stages and both orders. Only two values
  actually travel: `stockMap`, read by fourteen stages, and `planningShard`, read by four.

## Adding a stage

Drop a file in. Pick an unused `order` and a matching numeric prefix. Nothing else needs editing —
no core file, no list. `server/tests/livingEconomyPulseStages.test.js` fails the fast lane if a file
here is not registered, if two stages share an order, or if a prefix and an `order` disagree.

## What is deliberately not a stage

The work-budget setup and teardown stay in `runPulse`: they bracket the whole pulse rather than
being a step in it. The event durability check remains at the external procurement-fill boundary. The pulse's success bookkeeping — the
assignments that must land after every stage that can fail and before the state is written — is
`port.recordPulseSuccess`, called by `26-statePersist.js`, because some of them assign
module-level state a stage file cannot reach. It does not clear `lastPulseError` or the failure
streak: `runPulse` settles those after the registry returns, once it knows whether any stage
failed.

A stage whose work is several steps keeps them in a module one directory up, as
a stage with its own pipeline module does. The pipeline is handed the same
context the stage got, `runStage` included, so each step still gets its own work-budget bucket
under its own name — folding steps into one stage costs nothing in the timing report.

## Errors stay with the stage or item

The registry catches each stage failure, records a bounded warning and diagnostic, and proceeds.
A failed producer loses its pass values, including any partial value it wrote before throwing.
Consumers of a missing required value defer with `STAGE_INPUT_UNAVAILABLE`; they receive no stale
or invented stock. Independent stages and persistence continue. `optionalConsumes` names inputs
already declared in `consumes` that a stage can safely do without, as persistence can without a
new stock snapshot.

Inside stages, each deposit, job, run, order or demand catches its own errors and retains the
existing transaction fences and idempotent receipt identities. An ambiguous batch replays those
same identities one item at a time to identify the failed item and continue healthy ones.
Warnings name the stage, item ID and error, at most once per stage per minute.

**One error is never isolated: `xEveProductionPaused`.** `addEvent` throws it when the X-Eve
durability breaker is open. `runPulse` checks the breaker before any stage runs, and
`failItem`, `settleBatch` and the registry's per-stage catch rethrow a flagged error instead of
isolating it, so the pulse ends and nothing settles stock or ISK without its journal event. The
tick records it as one failed pulse.

`registry.run` returns the ids of the stages that failed. A pulse with any failed stage counts
toward `pulseTiming.consecutivePulseFailures` and keeps its `lastPulseError`; the streak raises
the log to ERROR at four and is what the stress sampler trips on. Only a pulse with no failed stage
clears them. `failItem` records the last error on an item only if the item is extensible, because
catalog stations and goods are frozen.

 Economy status and
Monitor retain at most 64 stage records, each with saturated counters and one last failure;
`STALLED` describes that work item and never suspends the entire economy.
