# Tuning a setting stopped reporting itself as a broken port, 2026-08-28

`0449c1b`, `396b7c3`, `2922ba6`. Three verify scripts asserted that tunable settings still held the
numbers they shipped with, so editing the settings file the installer deliberately does not own
turned the suite red with a **PORT** failure — the one classification
[RUNNING.md](../RUNNING.md#the-verify-suite) tells you to act on.

## The twelve-pin problem

`verifyAmbientTrafficPilot.js` pinned three ambient-traffic settings. `verifyXEveCore.js` and
`verifyLiveEventsCore.js` pinned every scheduler interval, budget and tick threshold between them.

A pin conflates two different questions:

- **Has the shipped default drifted?** A port-fidelity question, and a real one.
- **Is the operator's live value sane?** The operator's business, and not the port's.

Pinning answers the first by breaking on the second.

## The contract that replaced it

Default drift is checked against the port's **own schema** — the schema is where a shipped default
lives, so it cannot go stale against itself. Live values are checked against the bounds the schema
declares, plus whatever ordering the subsystem actually needs.

The checks that survived are the ones that describe a broken server rather than an edited one:

- An undock floor above the timeout still fails — that one leaves a convoy unable to ever warp.
- A load ladder that sheds before it warns still fails, and the failure names which two numbers are
  backwards.

## One helper, not three copies

Each of the three scripts carried its own copy of the helper that separates a shipped default from a
tuned value. It lives in `server/scripts/lib/configContract.js` now — the first shared library under
that directory — and it is injectable, so the contract itself has **8 fast-lane tests** where the
three copies had none.

## A related count that was also typed by hand

`verify-config.js` asserted a literal `12` module sections, which went stale the moment the
`allianceAi` section was added; section B had been red on arithmetic that says nothing about the
port. It counts off the schema now (18/18), and a missing or unexpected section is **named** rather
than reported as a count that does not match (`09b0dff`).
