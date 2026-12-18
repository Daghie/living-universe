# LU tooling assessment

Research dated 2026-09-18. Recommendation, not an implemented migration.

## Recommendation

Keep the CommonJS runtime and small stock insertions. Add development checks and
focused libraries around LU-owned services. Start with TypeScript checking existing
JavaScript, bounded disposable caches, and generated mutation-sequence tests.
No framework can infer the correct lifetime of a world index or remove an accidental
whole-world scan hidden inside a per-ship helper.

## What the repository tells us

The supplied checkout was on `consolidation/lane-perf-and-tests`, with unrelated
uncommitted work. This note is isolated on `docs/lu-tooling-assessment`, branched
from `dev`. Observations below include documentation in the supplied checkout;
recent findings may not yet exist on the base branch of this note.

- The root and server manifests have no direct TypeScript, ESLint, fast-check or
  lru-cache dependency. The server explicitly uses CommonJS and already uses
  better-sqlite3. This is not a dependency compatibility test.
- [Fleet scale](../LU-DEVELOPMENT.md#repeated-lookups) calls for work-count
  regressions, cache bounds and invalidation covering in-place mutations. The
  supplied checkout records planning snapshots that must not survive an await or
  authorize writes. Its September 17 replay reduced repeated lookup time; it did
  not establish an equivalent improvement in whole-server latency or fix an
  overnight leak.
- [The seam pilot](../SEAM-PILOT.md) moved code out of stock runtime functions without
  reducing the measured hunk count. Its conversions were reverted. A generic
  extension-framework migration has already failed to justify itself here.

## Packages and tools worth a pilot

### TypeScript as a development dependency

Use `typescript` and `@types/node`, keeping source as JavaScript. TypeScript can
check JavaScript through `allowJs`, `checkJs` or per-file `// @ts-check`, and use
JSDoc for contracts. Use `noEmit` so checking produces no JavaScript output.
CommonJS assignments are understood. Start with a small LU-owned service and
explicit dependency interfaces at stock boundaries. Imported dependencies can
expand the checking scope, so a file include list alone is not a complete boundary.
See [JavaScript checking](https://www.typescriptlang.org/docs/handbook/type-checking-javascript-files.html)
and [compiler options](https://www.typescriptlang.org/tsconfig/).

For LU, distinguish live rows from snapshots and table revisions from IDs. Typed
discriminated results can distinguish a valid empty result from a cache miss.
Readonly contracts can discourage accidental mutation, but do not freeze objects
or prove that a snapshot remains fresh. Type checking cannot prove bounded memory,
algorithmic complexity or correct invalidation.

Actual TypeScript files are also possible. Node 24 supports native type stripping
and CommonJS, including `.cts`. Default stripping requires erasable syntax, does
not check types, ignores tsconfig, and requires explicit TypeScript extensions in
require paths. Confirm the exact supported Node minor and audit service discovery,
packaging and verification before a runtime pilot. Compiling LU-owned TypeScript
to CommonJS is another option, but introduces a build/distribution step. Neither
option requires translating stock EveJS. See
[Node 24 TypeScript](https://nodejs.org/docs/latest-v24.x/api/typescript.html).

### lru-cache for disposable derived data

The package supports CommonJS and bounded entry counts or calculated sizes.
Use an explicit `max` or `maxSize`; TTL alone does not proactively purge expired
entries by default. Size accounting is application-supplied, not a measurement of
total process memory. See [lru-cache](https://isaacs.github.io/node-lru-cache/).

For LU, put it behind a small factory that requires an owner, a bound, invalidation
rules and teardown. Retain only derived data that can safely be recomputed. Do not
evict authoritative world state, pending writes or live orders. Eviction controls
retention; it does not make cached permissions correct after a revocation. A cache
whose constructor runs per lookup still repeats all of its initialization work.

### fast-check for cache correctness

Model-based tests generate command sequences and shrink failing cases. Model the
uncached answer, then compare cached results after inserts, updates, replacement,
deletion and revocation. Include valid empty results and operation-boundary refresh.
Use alongside the existing Node tests, not as a replacement test runner. See
[model-based testing](https://fast-check.dev/docs/advanced/model-based-testing/).

Keep deterministic work counters as well. Generated correctness tests do not prove
that a lookup avoids unrelated rows. Count rows visited, clones and index builds
at the actual repeated caller with large unrelated fixtures.

### ESLint and boundary validation

Use a narrow ESLint configuration for LU-owned code. Add targeted restrictions on
known bulk-read helpers in hot-path modules only after tracing the real call paths.
Linting flags syntax and known patterns, not arbitrary algorithmic cost. See
[ESLint rules](https://eslint.org/docs/latest/use/configure/rules).

Ajv is an optional boundary tool for config, imported data and IPC payloads.
Compile validators once and reuse them. Do not compile schemas per entity or
validate the entire world each tick. See
[Ajv getting started](https://ajv.js.org/guide/getting-started.html).

## Memory and scan work still needed

Use Node's existing diagnostics first. Compare RSS, heap and external-memory trends
under the workload that exposed growth, and track cache sizes and service-owned
listeners/timers. Compare retained objects between heap snapshots. Snapshots pause
the main thread and can require roughly twice the heap, so capture on a disposable
reproduction with headroom. See
[Node heap snapshots](https://nodejs.org/en/learn/diagnostics/memory/using-heap-snapshot).

The likely reusable LU abstraction is a small query/index owner with explicit
lookup methods and invalidation. Prefer targeted Maps or one operation-scoped
index; measure mutation and rebuild costs too. A database/ORM rewrite is not
justified by evidence that callers repeatedly materialize existing data.

## Suggested first implementation

Choose one LU-owned lookup/cache service with an existing regression. Add checked
JavaScript contracts, a bounded cache only where eviction is safe, generated
mutation tests and deterministic work counters. Compare results, repeated work,
retained memory and port diff size. Expand only after the pilot earns its cost.

This session reviewed repository documentation, dependency manifests and primary
tool documentation. No packages were installed, no runtime files changed, and no
performance or compatibility claims were tested. Game tests are not applicable to
this documentation-only change.
