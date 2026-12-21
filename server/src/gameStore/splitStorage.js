"use strict";

// One SQLite row per entity instead of one giant JSON blob, for any runtime state
// shaped like a few hot collections plus a pile of leftovers.
//
// It lives in gameStore because it is a persistence primitive and gameStore is the
// persistence layer. It spent a release under space/npc/ambientTraffic/ because the
// NPC population happened to need it first, which left gameStore's own
// rootSplitStorage requiring upwards into an NPC subsystem to reach it -- structures,
// sovereignty, industry jobs and planet state all reached disk through a file filed
// under ambient traffic. Nothing in here knows what an NPC is.
//
// Two subsystems store their state this way and had grown their own copy of it:
// the NPC population (livingUniverseState.js) split first, and the Living Economy
// (livingEconomySplitStorage.js) copied the design a release later. About 700
// lines were the same write path twice, so a fix to it landed in one copy or the
// other. This module is that write path, once; both callers are now declarations
// against it.
//
// The shape it stores, in every case:
//
//   - a MANIFEST row saying whether the split snapshot is complete, which
//     generation it is and when it was stamped;
//   - a META row holding everything that is not a collection and not one of the
//     broken-out flat rows;
//   - zero or more FLAT rows, each owning a named handful of state keys, so a
//     write that only touches counters does not also carry the telemetry
//     snapshots or the roaming plan;
//   - one row per entity for each declared COLLECTION, under its own top-level
//     key registered in sqliteStore's ROW_GROUPS.
//
// The caller's legacy blob is READ but never rewritten once the split snapshot
// exists. It stays on disk as a downgrade escape hatch: an older build that does
// not know these keys still finds the blob it expects, rewound to whenever the
// migration ran, rather than an empty world.
//
// What is a knob and what is data. The differences between the two callers are
// mostly declarations -- their paths, their collections, their flat rows, how
// their meta row is built. Three are genuinely behavioural and are flagged as
// such below: `deltaFastPath`, `validateSnapshotTimestamp` and
// `requireCollectionObject`. Nothing else about a caller changes what this file
// does.

const { isDeepStrictEqual } = require("util");

const UNSAFE_ENTITY_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MISSING = ["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"];

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function containerSize(value) {
  if (Array.isArray(value)) return value.length;
  if (isRecord(value)) return Object.keys(value).length;
  return null;
}

function describeValue(value) {
  const size = containerSize(value);
  if (size === null) return value === null ? "null" : typeof value;
  return Array.isArray(value) ? `array of ${size}` : `object of ${size}`;
}

// The object a collection's container lives in. `containerPath` names a NESTED container
// (market lane B: state.factionMarkets.tradeWars.campaigns); `container` alone is the
// one-level form (state.procurement.orders).
function collectionContainer(state, spec) {
  if (Array.isArray(spec.containerPath)) {
    let holder = state;
    for (const key of spec.containerPath) holder = isRecord(holder) ? holder[key] : undefined;
    return isRecord(holder) ? holder : {};
  }
  return spec.container
    ? (isRecord(state) && isRecord(state[spec.container]) ? state[spec.container] : {})
    : (isRecord(state) ? state : {});
}

function readCollectionFrom(state, spec) {
  const source = collectionContainer(state, spec);
  const key = spec.containerPath || spec.container ? spec.containerKey : spec.stateKey;
  return isRecord(source[key]) ? source[key] : {};
}

/**
 * The collection exactly as the caller's state holds it, uncoerced. readCollectionFrom
 * answers `{}` for anything that is not an object, which is what the write path
 * wants and the opposite of what a "this must be an object" check needs.
 */
function rawCollectionSlot(state, spec) {
  const source = collectionContainer(state, spec);
  return source[spec.containerPath || spec.container ? spec.containerKey : spec.stateKey];
}

function assignCollectionInto(target, spec, collection) {
  if (Array.isArray(spec.containerPath)) {
    // Like a nullable container: a nested path that does not exist and has no rows is the state
    // the caller saved; do not invent factionMarkets/tradeWars just to hold an empty map.
    const exists = spec.containerPath.reduce((holder, key) => (isRecord(holder) ? holder[key] : undefined), target);
    if (!isRecord(exists) && Object.keys(collection).length === 0) return;
    let holder = target;
    for (const key of spec.containerPath) {
      // Assembly starts with a shallow copy of stored metadata: never edit the store's objects.
      holder[key] = isRecord(holder[key]) ? { ...holder[key] } : {};
      holder = holder[key];
    }
    holder[spec.containerKey] = collection;
    return;
  }
  if (!spec.container) {
    target[spec.stateKey] = collection;
    return;
  }
  // A container that is null (or absent) in the state and has no rows is the
  // state the caller saved; inventing `{ groups: {} }` there would turn a
  // "never initialised" null into an initialised-but-empty object.
  if (spec.nullableContainer === true && !isRecord(target[spec.container]) &&
      Object.keys(collection).length === 0) {
    return;
  }
  // Assembly starts with a shallow copy of stored metadata. Detach this
  // container before attaching its collection, so a read never edits the store.
  target[spec.container] = isRecord(target[spec.container])
    ? { ...target[spec.container] } : {};
  target[spec.container][spec.containerKey] = collection;
}

/**
 * Fill in the names a collection spec derives from its state key, so a caller
 * declares `{ stateKey, path, idField }` and gets the count field and the dirty
 * and removed option names for free. A caller that already spells them out --
 * because its option names are part of a published interface -- keeps what it
 * wrote.
 * `keyOnly: true` is for records whose identity lives only in the collection
 * key, such as receipts keyed by operation or a planet's compound colony key.
 * It keeps key-safety and object-shape checks without inventing an ID field.
 */
/**
 * The write option a collection answers to, `dirtyJobsIDs` from `("dirty", "jobs")`.
 * A caller that marks its own deltas has to spell the same name this engine reads,
 * so the derivation is exported rather than restated: two copies of it agreeing is
 * a thing to test, one copy is a thing that cannot disagree.
 */
function collectionOptionName(prefix, stateKey) {
  return `${prefix}${stateKey[0].toUpperCase()}${stateKey.slice(1)}IDs`;
}

// `coldFields` (b29 L11 step 2c): fields of a record that are big and almost never change. They are
// stored in a sibling row under `coldPath`, so the frequent saves of the small rest write only the
// main row. Both rows carry `coldRev`; a cold write bumps it, and a main row whose cold row is missing
// or at another revision is half a save and is refused as torn.
function hasColdRow(spec) {
  return Boolean(spec && spec.coldPath && spec.coldFieldSet && spec.coldFieldSet.size > 0);
}

function splitColdRecord(spec, record) {
  const main = {};
  const cold = { [spec.idField]: record[spec.idField] };
  for (const key of Object.keys(record)) {
    // undefined is what JSON drops: kept, it would make every stored row read as changed.
    if (key === "coldRev" || record[key] === undefined) continue;
    if (spec.coldFieldSet.has(key)) cold[key] = record[key];
    else main[key] = record[key];
  }
  return { main, cold };
}

// A main row and its cold row back into the record the caller saved: one shallow object per record,
// the stored rows themselves untouched (the store hands out its live cache objects).
function mergeColdRecord(row, cold) {
  if (!isRecord(row) || row.coldRev === undefined) return row;
  const merged = isRecord(cold) ? { ...row, ...cold } : { ...row };
  delete merged.coldRev;
  return merged;
}

// `mirrorFields` (b29 L11 lever A): a field that copies a field of another collection's record -- an
// actor's currentSystemID is its flight's. While the two agree, the stored row leaves the copy out and
// carries `marker: 1`, so a change of the source (a jump) does not rewrite this row; the load puts the
// copy back from the source row. A record whose value differs, or whose source record is not in the
// same state, stores its own value. Entry: { field, from: <stateKey>, via: <field naming the source ID>,
// marker }.
function hasMirror(spec) {
  return Boolean(spec && Array.isArray(spec.mirrorFields) && spec.mirrorFields.length > 0);
}

function mirrorSourceRecord(mirror, record, sources) {
  let collection = sources[mirror.from];
  const sourceID = record[mirror.via];
  if (!isRecord(collection) || sourceID === undefined || sourceID === null) return undefined;
  const key = String(sourceID);
  // A view of the source rows as a write leaves them (see mirrorSourcesAfterWrite): the rows that
  // write touches laid over the stored ones, null for a row it removes. No copy of either collection.
  if (collection.afterWrite === true) {
    if (collection.overlay.has(key)) {
      const row = collection.overlay.get(key);
      return isRecord(row) ? row : undefined;
    }
    collection = collection.stored;
    if (!isRecord(collection)) return undefined;
  }
  return hasOwn(collection, key) && isRecord(collection[key]) ? collection[key] : undefined;
}

const isMirrorValue = (value) => typeof value === "number" && Number.isFinite(value);

// The record as it is stored: a shallow copy only when a mirrored field is left out.
function mirrorStoredForm(spec, record, sources) {
  if (!hasMirror(spec) || !isRecord(record)) return record;
  let stored = record;
  for (const mirror of spec.mirrorFields) {
    const own = record[mirror.field];
    const source = mirrorSourceRecord(mirror, record, sources);
    const mirrored = isMirrorValue(own) && source !== undefined && source[mirror.field] === own;
    if (!mirrored && !hasOwn(record, mirror.marker)) continue;
    if (stored === record) stored = { ...record };
    delete stored[mirror.marker];
    if (mirrored) {
      delete stored[mirror.field];
      stored[mirror.marker] = 1;
    }
  }
  return stored;
}

// A stored collection back into the records the caller saved: the mirrored field from its source,
// the marker gone. Rows without a marker are returned as they are.
function mirrorRestoreCollection(spec, collection, sources) {
  if (!hasMirror(spec) || !isRecord(collection)) return collection;
  let restored = collection;
  for (const [entityID, row] of Object.entries(collection)) {
    if (!isRecord(row) || !spec.mirrorFields.some((mirror) => hasOwn(row, mirror.marker))) continue;
    if (restored === collection) restored = { ...collection };
    const record = { ...row };
    for (const mirror of spec.mirrorFields) {
      if (!hasOwn(record, mirror.marker)) continue;
      delete record[mirror.marker];
      const source = mirrorSourceRecord(mirror, record, sources);
      if (source !== undefined) record[mirror.field] = source[mirror.field];
    }
    restored[entityID] = record;
  }
  return restored;
}

// A stored row with a marker whose source row is missing or holds no value is half a save.
function mirrorTornReason(spec, collection, sources) {
  if (!hasMirror(spec) || !isRecord(collection)) return null;
  for (const [entityID, row] of Object.entries(collection)) {
    if (!isRecord(row)) continue;
    for (const mirror of spec.mirrorFields) {
      if (!hasOwn(row, mirror.marker)) continue;
      const source = mirrorSourceRecord(mirror, row, sources);
      if (source === undefined || !isMirrorValue(source[mirror.field])) {
        return `${spec.stateKey}.${entityID} ${mirror.field} mirrors ${mirror.from}.${row[mirror.via]}, which is not saved`;
      }
    }
  }
  return null;
}

// Stored rows with a marker that this write must compare whatever the caller marked: those whose source
// is not in the state being written (rewritten with their own value, so no marker outlives its source
// row), and those whose source is written by this pass (`changedSources[from]`: a Set of source IDs, or
// true for all) -- a record that did not follow its source then stores its own value. `orphans` (same
// pass): stored marker rows the state no longer carries whose source row this write leaves without.
function mirrorDependentIDs(spec, currentCollection, sourceCollection, sources, changedSources, orphans = null) {
  const ids = [];
  if (!hasMirror(spec) || !isRecord(currentCollection)) return ids;
  for (const [entityID, row] of Object.entries(currentCollection)) {
    if (!isRecord(row)) continue;
    if (!hasOwn(sourceCollection, entityID)) {
      if (orphans && spec.mirrorFields.some((mirror) => hasOwn(row, mirror.marker) &&
          mirrorSourceRecord(mirror, row, sources) === undefined)) {
        orphans.push(entityID);
      }
      continue;
    }
    const record = sourceCollection[entityID];
    if (spec.mirrorFields.some((mirror) => {
      if (!hasOwn(row, mirror.marker)) return false;
      const source = mirrorSourceRecord(mirror, row, sources);
      if (source === undefined) return true;
      const changed = changedSources[mirror.from];
      if (!(changed === true || (changed instanceof Set && changed.has(String(row[mirror.via]))))) return false;
      // T3d: the stored marker is still right while the pilot still follows that source (same via, same
      // value): its row needs no compare. A pilot change other than the mirrored field is marked by its caller.
      return !(isRecord(record) && String(record[mirror.via]) === String(row[mirror.via]) &&
        isMirrorValue(record[mirror.field]) && record[mirror.field] === source[mirror.field]);
    })) {
      ids.push(entityID);
    }
  }
  return ids;
}

function completeCollectionSpec(spec) {
  return Object.freeze({
    ...spec,
    countField: spec.countField || `${spec.stateKey}Count`,
    coldFieldSet: Array.isArray(spec.coldFields) ? new Set(spec.coldFields) : null,
    dirtyOption: spec.dirtyOption || collectionOptionName("dirty", spec.stateKey),
    removedOption: spec.removedOption || collectionOptionName("removed", spec.stateKey),
    // Set on a spec whose caller supports "and drop any stored row this state no
    // longer has", which is a sweep rather than a delta and so is opt-in per
    // write.
    reconcileOption: spec.reconcileOption || null,
  });
}

/**
 * @param {object} options
 * @param {object} options.database            gameStore, or anything with read/write/remove
 * @param {string} options.tableName
 * @param {string} options.label               human name, used in error messages
 * @param {string} options.errorNamespace      error-code prefix, e.g. LIVING_UNIVERSE_STORAGE
 * @param {string} options.batchTokenPrefix    e.g. LUV2
 * @param {number} options.storageSchemaVersion
 * @param {number[]} options.legacyStorageSchemaVersions  versions of the layout this one replaces: a
 *   complete snapshot at one of them loads (its collections fall back to the rows they used to live in)
 *   and its first write is a full rewrite into this version. An older build, which knows only its own
 *   version, refuses the newer snapshot instead of loading it short.
 * @param {string} options.rowKeySeparator     the separator an entity key may not contain
 * @param {object} options.paths               { manifest, meta } plus one per flat row
 * @param {Array}  options.collectionSpecs     one row per entity, each; `introducedLater: true`
 *   lets a save whose manifest predates the collection (no count, no rows) load as empty
 * @param {object} options.collectionFallbackRows stateKey -> flat-row name for an
 *   older layout that must remain readable until its first full rewrite
 * @param {Array}  options.flatRows            { name, keys, defaultDirty, required, build, assemble,
 *   validate } -- `validate(storedRow, components)` may refuse a snapshot whose rows disagree
 * @param {Function} options.normalizeState
 * @param {Function} options.buildDefaultState
 * @param {Function} options.buildMeta         everything not a collection and not a flat row
 * @param {object} options.manifestExtras      merged into every manifest this writes
 * @param {Array}  options.migrationManifestKeys manifest-extra keys whose absence or
 *   old value forces one full rewrite before delta writes are allowed
 * @param {object} options.rowWriteOptions     passed to database.write for entity and flat rows
 * @param {boolean} options.deltaFastPath      read only the rows a delta touches
 * @param {boolean} options.stageManifestOnEveryWrite  mark the snapshot unreadable for the
 *   duration of every write, not just a full rewrite
 * @param {boolean} options.validateSnapshotTimestamp  meta.updatedAtMs must equal the manifest's
 * @param {boolean} options.requireCollectionObject    a non-object collection is an error, not empty
 * @param {string} options.stampRow            flat row holding updatedAtMs when meta does not
 * @param {object} options.log
 */
function createSplitStorage({
  database,
  tableName,
  label,
  errorNamespace,
  batchTokenPrefix,
  storageSchemaVersion,
  legacyStorageSchemaVersions = [],
  rowKeySeparator,
  paths,
  collectionSpecs,
  collectionFallbackRows = {},
  flatRows = [],
  normalizeState,
  buildDefaultState,
  buildMeta: buildMetaRaw,
  manifestExtras: manifestExtrasRaw = null,
  migrationManifestKeys: migrationManifestKeysRaw = [],
  rowSplitRevision = null,
  rowWriteOptions = undefined,
  deltaFastPath = false,
  stageManifestOnEveryWrite = false,
  validateSnapshotTimestamp = false,
  requireCollectionObject = false,
  stampRow = null,
  log = null,
}) {
  // The row layout's own version. A world saved before the layout (no revision in
  // its manifest) is a complete world in the old layout: it loads, and its first
  // write is a full rewrite into the new one (the migration key below). The
  // revision rides in the meta row too, so a torn save -- new meta beside an old
  // manifest, or the reverse -- reads as invalid instead of as a world that lost
  // the fields the new layout moved out of meta.
  const manifestExtras = rowSplitRevision
    ? { ...(isRecord(manifestExtrasRaw) ? manifestExtrasRaw : {}), rowSplitRevision }
    : manifestExtrasRaw;
  const migrationManifestKeys = rowSplitRevision
    ? [...migrationManifestKeysRaw, "rowSplitRevision"]
    : migrationManifestKeysRaw;
  const buildMeta = rowSplitRevision
    ? (state) => ({ ...buildMetaRaw(state), rowSplitRevision })
    : buildMetaRaw;
  const COLLECTION_SPECS = Object.freeze(collectionSpecs.map(completeCollectionSpec));
  // A mirror needs every stored row of its collection on each write (orphan markers are found there)
  // and a source collection of this store.
  for (const spec of COLLECTION_SPECS) {
    if (!hasMirror(spec)) continue;
    if (deltaFastPath) throw new Error(`${label}: mirrorFields on ${spec.stateKey} need deltaFastPath false`);
    for (const mirror of spec.mirrorFields) {
      if (!COLLECTION_SPECS.some((candidate) => candidate.stateKey === mirror.from) ||
          !mirror.field || !mirror.via || !mirror.marker) {
        throw new Error(`${label}: bad mirrorFields entry on ${spec.stateKey}`);
      }
    }
  }
  // The source collections the mirrors read, out of a state or out of the stored components.
  function mirrorSourcesFromState(state) {
    const sources = {};
    for (const spec of COLLECTION_SPECS) {
      if (!hasMirror(spec)) continue;
      for (const mirror of spec.mirrorFields) {
        const from = COLLECTION_SPECS.find((candidate) => candidate.stateKey === mirror.from);
        sources[mirror.from] = readCollectionFrom(state, from);
      }
    }
    return sources;
  }
  // The source collections as the store will hold them once this write lands: a source row this pass
  // writes reads from the state, any other from the stored row, and a row this pass removes is gone. A
  // marker taken against the caller's state alone could name a flight row the store does not have (a
  // flight the caller never marked dirty), and the check after the write then finds the actor row
  // mirroring a missing source with the complete manifest already on disk: a torn save that refuses
  // every later write (b29 L11 lever A, MJW:473).
  function mirrorSourcesAfterWrite(plan, current) {
    const sources = {};
    for (const spec of COLLECTION_SPECS) {
      if (!hasMirror(spec)) continue;
      for (const mirror of spec.mirrorFields) {
        if (hasOwn(sources, mirror.from)) continue;
        const from = COLLECTION_SPECS.find((candidate) => candidate.stateKey === mirror.from);
        const stateCollection = readCollectionFrom(plan.source, from);
        if (plan.fullRewrite || from.autoDiff === true) {
          sources[mirror.from] = stateCollection;
          continue;
        }
        // Sized by the rows this pass touches, not by the collection (see mirrorSourceRecord).
        const overlay = new Map();
        const removedIDs = plan.removed[from.stateKey];
        for (const entityID of plan.dirty[from.stateKey]) {
          overlay.set(entityID, !removedIDs.has(entityID) && hasOwn(stateCollection, entityID)
            ? stateCollection[entityID] : null);
        }
        for (const entityID of removedIDs) overlay.set(entityID, null);
        const view = { afterWrite: true, stored: collectionFromComponents(current.components, from), overlay };
        sources[mirror.from] = view;
      }
    }
    return sources;
  }
  function mirrorSourcesFromComponents(components) {
    const sources = {};
    for (const spec of COLLECTION_SPECS) {
      if (!hasMirror(spec)) continue;
      for (const mirror of spec.mirrorFields) {
        const from = COLLECTION_SPECS.find((candidate) => candidate.stateKey === mirror.from);
        sources[mirror.from] = collectionFromComponents(components, from);
      }
    }
    return sources;
  }
  const FLAT_ROWS = Object.freeze(flatRows.map((row) => Object.freeze({
    required: false,
    defaultDirty: false,
    build: null,
    ...row,
    dirtyKey: `${row.name}Dirty`,
    statsKey: `${row.name}Writes`,
  })));
  const ROW_LABELS = ["manifest", "meta", ...FLAT_ROWS.map((row) => row.name)];
  // A caller that reads every row on every write can always restate the counts,
  // and so can always be held to them. One that takes the delta fast path
  // deliberately does not know them, which is why counts are only authoritative
  // after a full rewrite there.
  const countsAlwaysAuthoritative = deltaFastPath !== true;
  // `stampRow`: the flat row that carries the state's updatedAtMs when it is not in meta (the
  // economy's hot counter row, b29 L11), so the meta row is not rewritten by every save's clock.
  function stampOf(components) {
    const hot = stampRow && components ? components[stampRow] : null;
    const holder = isRecord(hot) && hasOwn(hot, "updatedAtMs") ? hot : components && components.meta;
    return Math.max(0, Math.trunc(Number(holder && holder.updatedAtMs) || 0));
  }

  // The meta row is still the older layout's (a conversion that never finished): convert again.
  function metaLayoutIsStale(meta) {
    return Boolean(rowSplitRevision) && isRecord(meta) && meta.rowSplitRevision !== rowSplitRevision;
  }

  function manifestRequiresUpgrade(manifest) {
    if (isRecord(manifest) && legacyStorageSchemaVersions.includes(manifest.storageSchemaVersion)) return true;
    if (!isRecord(manifest) || !isRecord(manifestExtras)) return false;
    return migrationManifestKeys.some((key) => (
      !isDeepStrictEqual(manifest[key], manifestExtras[key])
    ));
  }

  // The collection as an older layout stored it: inside the named row, at the
  // spec's own place (top level, or under its container). `fallbackPath` names a
  // deeper place in the older row when the collection was nested two levels down
  // (market lane B: factionMarkets.tradeWars.campaigns inside the faction-markets
  // row, which is itself the whole `factionMarkets` object).
  function fallbackCollection(components, spec) {
    const rowName = collectionFallbackRows[spec.stateKey];
    const row = rowName && components ? components[rowName] : null;
    if (!isRecord(row)) return null;
    let value;
    if (Array.isArray(spec.fallbackPath)) {
      value = row;
      for (const key of spec.fallbackPath) value = isRecord(value) ? value[key] : undefined;
    } else {
      const holder = spec.container ? row[spec.container] : row;
      value = isRecord(holder)
        ? holder[spec.container ? spec.containerKey : spec.stateKey]
        : undefined;
    }
    return isRecord(value) ? value : null;
  }

  function collectionUsesFallback(components, spec) {
    const rowName = collectionFallbackRows[spec.stateKey];
    const presence = components && components.groupPresence
      ? components.groupPresence[spec.stateKey]
      : undefined;
    const group = components && components.groups && components.groups[spec.stateKey];
    return Boolean(
      rowName &&
      components &&
      // `fallbackWins`: the older row still holding the collection means the save is
      // in the older layout, whatever rows of the new one sit beside it -- those can
      // only be what an interrupted conversion had written so far.
      (spec.fallbackWins === true || presence === false || (presence === undefined &&
        (!isRecord(group) || Object.keys(group).length === 0))) &&
      fallbackCollection(components, spec)
    );
  }

  function collectionFromComponents(components, spec) {
    if (collectionUsesFallback(components, spec)) {
      return fallbackCollection(components, spec);
    }
    return components && components.groups && isRecord(components.groups[spec.stateKey])
      ? components.groups[spec.stateKey]
      : {};
  }

  function code(suffix) {
    return `${errorNamespace}_${suffix}`;
  }

  function warn(message) {
    try {
      if (log && typeof log.warn === "function") log.warn(message);
    } catch (error) {
      /* a diagnostic must never be the thing that breaks a read */
    }
  }

  function info(message) {
    try {
      if (log && typeof log.info === "function") log.info(message);
    } catch (error) {
      /* a diagnostic must never be the thing that breaks a write */
    }
  }

  // ── the one-time conversion into the row layout of `rowSplitRevision` ──
  // The owner has to be able to see it happen, once: one line per row group saying what
  // the group was inside the older rows and what it is now.
  function jsonBytes(value) {
    return value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
  }

  function oldValueOf(components, key, specs) {
    for (const name of ["meta", ...FLAT_ROWS.map((row) => row.name)]) {
      const row = components[name];
      if (!isRecord(row) || !hasOwn(row, key)) continue;
      const dropped = specs.filter((spec) => spec.container === key).map((spec) => spec.containerKey);
      if (dropped.length === 0 || !isRecord(row[key])) return row[key];
      const copy = { ...row[key] };
      for (const name of dropped) delete copy[name];
      return copy;
    }
    return undefined;
  }

  function describeConversion(components, source) {
    const groups = [];
    for (const spec of COLLECTION_SPECS) {
      if (spec.fallbackWins !== true) continue;
      const before = fallbackCollection(components, spec);
      const after = readCollectionFrom(source, spec);
      groups.push({
        name: Array.isArray(spec.containerPath) ? `${spec.containerPath.join(".")}.${spec.containerKey}`
          : (spec.container ? `${spec.container}.${spec.containerKey}` : spec.stateKey),
        oldBytes: jsonBytes(before), rows: Object.keys(after).length,
        newBytes: Object.values(after).reduce((total, record) => total + jsonBytes(record), 0),
      });
    }
    for (const row of FLAT_ROWS) {
      if (!row.since) continue;
      groups.push({
        name: row.name,
        oldBytes: typeof row.oldBytes === "function" ? row.oldBytes(components, jsonBytes) : row.keys.reduce((total, key) => total + jsonBytes(oldValueOf(components, key, COLLECTION_SPECS)), 0),
        rows: 1, newBytes: jsonBytes(buildFlatRow(row, source)),
      });
    }
    groups.push({
      name: "meta", oldBytes: jsonBytes(components.meta), rows: 1, newBytes: jsonBytes(buildMeta(source)),
    });
    return groups;
  }

  function reportConversion(groups, startedAtMs) {
    const took = Math.max(0, Math.round(Date.now() - startedAtMs));
    for (const group of groups) {
      info(
        `[${errorNamespace}] Row split (layout ${rowSplitRevision}): ${group.name}: ` +
        `${group.oldBytes} bytes in the older rows -> ${group.rows} row(s), ${group.newBytes} bytes; ` +
        `conversion save took ${took} ms.`,
      );
    }
  }

  let lastRefusalLogged = null;
  let cutOffRefusedAtLoad = false;
  let nextBatchSequence = 1;
  let lastPersistenceStatus = {
    storageSchemaVersion,
    source: "uninitialized",
    lastBatchToken: null,
    lastGeneration: 0,
    lastSnapshotUpdatedAtMs: 0,
    lastWriteStats: null,
    lastError: null,
    lastCoercion: null,
  };
  // Set by every assembleState call and read by readSnapshot immediately after,
  // so it always describes the assembly that is being reported on.
  let lastAssemblyCoercions = [];

  function validateEntityKey(entityKey) {
    const normalized = String(entityKey == null ? "" : entityKey);
    if (
      normalized.length === 0 ||
      normalized.includes("/") ||
      normalized.includes(rowKeySeparator) ||
      UNSAFE_ENTITY_KEYS.has(normalized)
    ) {
      const error = new Error(
        `${label} persistence entity key is unsafe: ${JSON.stringify(normalized)}`,
      );
      error.code = code("ENTITY_KEY_INVALID");
      error.entityKey = normalized;
      throw error;
    }
    return normalized;
  }

  function normalizeIDIterable(value, optionName) {
    if (value === undefined || value === null) return new Set();
    let values;
    if (typeof value === "string" || typeof value === "number") {
      values = [value];
    } else if (typeof value[Symbol.iterator] === "function") {
      values = [...value];
    } else {
      const error = new Error(`${optionName} must be an iterable of entity IDs`);
      error.code = code("DIRTY_IDS_INVALID");
      throw error;
    }
    return new Set(values.map(validateEntityKey));
  }

  function validateCollection(collection, spec) {
    if (!isRecord(collection)) {
      return { valid: false, reason: `${spec.stateKey} is not an object` };
    }
    for (const [entityKey, record] of Object.entries(collection)) {
      try {
        validateEntityKey(entityKey);
      } catch (error) {
        return { valid: false, reason: error.code, error };
      }
      if (
        !isRecord(record) ||
        (spec.keyOnly !== true &&
          String(record[spec.idField] == null ? "" : record[spec.idField]) !== entityKey)
      ) {
        return {
          valid: false,
          reason: `${spec.stateKey}.${entityKey} does not match ${spec.idField}`,
        };
      }
    }
    return { valid: true };
  }

  function buildKeyedRow(state, keys) {
    const row = { storageSchemaVersion };
    for (const key of keys) {
      row[key] = cloneValue(isRecord(state) ? state[key] : undefined);
    }
    return row;
  }

  function buildFlatRow(row, state) {
    return typeof row.build === "function" ? row.build(state) : buildKeyedRow(state, row.keys);
  }

  function readPath(pathArg) {
    const result = database.read(tableName, pathArg);
    return {
      exists: Boolean(result && result.success === true),
      errorMsg: (result && result.errorMsg) || null,
      data: result && result.success === true ? result.data : null,
    };
  }

  function readLegacySnapshot(legacyPath) {
    const result = readPath(legacyPath);
    const exists = result.exists && isRecord(result.data);
    return {
      exists,
      raw: exists ? result.data : null,
      updatedAtMs: exists ? Math.max(0, Number(result.data.updatedAtMs) || 0) : 0,
    };
  }

  /**
   * The legacy blob's timestamp WITHOUT reading the blob. Reading the whole
   * 12 MB row on every write to compare one number is most of what a delta
   * write costs, and the point of the split is that no hot path touches the
   * whole dataset.
   */
  function readLegacyUpdatedAtMs(legacyPath) {
    const result = readPath(`${legacyPath}/updatedAtMs`);
    if (!result.exists) return { exists: false, updatedAtMs: 0 };
    return { exists: true, updatedAtMs: Math.max(0, Number(result.data) || 0) };
  }

  /**
   * Read only the rows a delta write is about to touch: the manifest, the flat
   * rows whose dirty flag is set, and the individual entity rows named in the
   * change-set. Deliberately NOT a whole-snapshot read - it must stay O(changed)
   * rather than O(world), or a per-event write is cheap on disk and expensive on
   * CPU instead.
   */
  function readTouchedComponents(manifest, plan) {
    const components = {
      manifest,
      meta: plan.metaDirty ? readPath(paths.meta).data : null,
      groups: {},
      groupPresence: {},
      coldGroups: {},
      readErrors: [],
      coercions: [],
    };
    for (const row of FLAT_ROWS) {
      components[row.name] = plan[row.dirtyKey] ? readPath(paths[row.name]).data : null;
    }
    for (const spec of COLLECTION_SPECS) {
      let group = {};
      if (spec.autoDiff === true) {
        // Compared against everything stored, so it is read whole. gameStore hands
        // out the live cache object, so this is a lookup and not a copy.
        const result = readPath(spec.path);
        if (result.exists && isRecord(result.data)) group = result.data;
      } else {
        for (const entityID of new Set([
          ...plan.dirty[spec.stateKey],
          ...plan.removed[spec.stateKey],
        ])) {
          const result = readPath(`${spec.path}/${entityID}`);
          if (result.exists) group[entityID] = result.data;
        }
      }
      components.groups[spec.stateKey] = group;
      if (hasColdRow(spec)) {
        const coldGroup = {};
        for (const entityID of Object.keys(group)) {
          const result = readPath(`${spec.coldPath}/${entityID}`);
          if (result.exists) coldGroup[entityID] = result.data;
        }
        components.coldGroups[spec.stateKey] = coldGroup;
      }
      // Delta eligibility refuses any manifest that still needs a fallback
      // migration, so touched groups are authoritative on this path.
      components.groupPresence[spec.stateKey] = true;
    }
    return components;
  }

  function readComponents() {
    const components = {
      manifest: null,
      meta: null,
      groups: {},
      groupPresence: {},
      coldGroups: {},
      readErrors: [],
      coercions: [],
    };
    for (const row of FLAT_ROWS) components[row.name] = null;
    for (const rowLabel of ROW_LABELS) {
      const result = readPath(paths[rowLabel]);
      components[rowLabel] = result.exists && isRecord(result.data) ? result.data : null;
      if (!result.exists && result.errorMsg && !MISSING.includes(result.errorMsg)) {
        components.readErrors.push({ path: rowLabel, errorMsg: result.errorMsg });
      }
      // A flat row that is present but is not a record gets nulled just above,
      // and the keys it should have carried then fall to normalizeState's
      // defaults - a mangled events row becomes an empty ring. The repair is
      // deliberate; being unable to tell it from a healthy read was not. The
      // collection rows below have recorded their equivalent since day one.
      if (result.exists && !isRecord(result.data)) {
        components.coercions.push({
          path: rowLabel,
          reason: "INVALID_ROW_SHAPE",
          detail: `row held ${describeValue(result.data)}, not a record`,
          rowsLost: containerSize(result.data) || 0,
        });
      }
    }
    for (const spec of COLLECTION_SPECS) {
      const result = readPath(spec.path);
      components.groupPresence[spec.stateKey] = result.exists;
      components.groups[spec.stateKey] = result.exists && isRecord(result.data)
        ? result.data
        : {};
      if (result.exists && !isRecord(result.data)) {
        components.readErrors.push({ path: spec.stateKey, errorMsg: "INVALID_ROW_SHAPE" });
      }
      if (!result.exists && result.errorMsg && !MISSING.includes(result.errorMsg)) {
        components.readErrors.push({ path: spec.stateKey, errorMsg: result.errorMsg });
      }
      if (hasColdRow(spec)) {
        const cold = readPath(spec.coldPath);
        components.coldGroups[spec.stateKey] = cold.exists && isRecord(cold.data) ? cold.data : {};
        if (!cold.exists && cold.errorMsg && !MISSING.includes(cold.errorMsg)) {
          components.readErrors.push({ path: `${spec.stateKey} (cold)`, errorMsg: cold.errorMsg });
        }
      }
    }
    return components;
  }

  function validateComponents(components, options = {}) {
    if (!isRecord(components)) return { valid: false, reason: "components missing" };
    if (components.readErrors && components.readErrors.length > 0) {
      return { valid: false, reason: "component read failed" };
    }
    const manifest = components.manifest;
    // A manifest stamped by a NEWER build (a schema above ours that is not one of our older layouts)
    // is a world this build cannot read whole. Reading it as merely incomplete would load the legacy
    // copy or defaults, and the next save would write them over the newer rows: refuse instead, like a
    // torn save (b29 L11 review R4 point 5). It protects downgrades from this build on; a build from
    // before it cannot be taught.
    if (isRecord(manifest) && Number.isSafeInteger(manifest.storageSchemaVersion) &&
        manifest.storageSchemaVersion > storageSchemaVersion) {
      return { valid: false, reason: `saved by a newer build (schema ${manifest.storageSchemaVersion})`,
        torn: true, newerBuild: true };
    }
    if (
      !isRecord(manifest) ||
      (manifest.storageSchemaVersion !== storageSchemaVersion &&
        !legacyStorageSchemaVersions.includes(manifest.storageSchemaVersion)) ||
      manifest.status !== "complete"
    ) {
      // cutOff: a "building" manifest with rows behind it = a save that died half way.
      const rowsPresent = isRecord(components.meta) ||
        Object.values(components.groups || {}).some((group) => isRecord(group) && Object.keys(group).length > 0);
      const cutOff = isRecord(manifest) && manifest.status === "building" && rowsPresent;
      return cutOff
        ? { valid: false, reason: "manifest incomplete (save cut off)", cutOff: true }
        : { valid: false, reason: "manifest incomplete" };
    }
    if (!isRecord(components.meta)) {
      return { valid: false, reason: "meta row missing" };
    }
    // A meta row of the new layout needs the manifest of the new layout. A meta row WITHOUT the
    // revision is the older layout's, which still holds everything the new rows would: the save loads
    // from it, whatever the manifest says (a manifest that got ahead of its meta row is the tear a
    // restart can plausibly see), and the next write converts again.
    if (rowSplitRevision && components.meta.rowSplitRevision !== undefined &&
        components.meta.rowSplitRevision !== manifest.rowSplitRevision) {
      // `torn`: a meta row of the new layout beside a manifest that does not match it. The older
      // rows are already gone (the meta row replaced them), so this save can neither be loaded nor
      // be mistaken for an empty world: see readSnapshot.
      return { valid: false, reason: "row split revision mismatch", torn: true };
    }
    // A row that carried data in the older layout (the roaming row held the groups) and has been
    // rewritten for the new one says so; beside a meta row or manifest of the older layout it is the
    // other half of a conversion that did not land whole, and the older data it replaced is gone.
    if (rowSplitRevision) {
      for (const row of FLAT_ROWS) {
        const stored = components[row.name];
        if (isRecord(stored) && stored.rowSplitRevision !== undefined &&
            stored.rowSplitRevision !== components.meta.rowSplitRevision) {
          return { valid: false, reason: `${row.name} row is ahead of the meta row`, torn: true };
        }
      }
    }
    for (const row of FLAT_ROWS) {
      // `since`: a row the layout of that revision introduced. A save in that layout
      // always has it, so its absence is a torn save and not an older one.
      const needed = row.required ||
        (rowSplitRevision && row.since && Number(components.meta.rowSplitRevision) >= row.since);
      if (needed && !isRecord(components[row.name])) {
        return { valid: false, reason: `${row.name} row missing`,
          torn: Boolean(rowSplitRevision && row.since && !row.required) };
      }
      // `validate`: a row that describes other rows (the economy's event ring header and its chunk
      // rows) says whether they agree; a refusal is returned as it is (torn or not). Asked whether
      // the row is there or not, so a row the meta row says must exist can refuse its absence.
      if (typeof row.validate === "function") {
        const verdict = row.validate(components[row.name], components);
        if (verdict && verdict.valid === false) return verdict;
      }
    }
    if (
      !Number.isSafeInteger(manifest.snapshotUpdatedAtMs) ||
      manifest.snapshotUpdatedAtMs < 0
    ) {
      return { valid: false, reason: "snapshot timestamp invalid" };
    }
    if (
      validateSnapshotTimestamp &&
      stampOf(components) !== manifest.snapshotUpdatedAtMs
    ) {
      return { valid: false, reason: "snapshot timestamp mismatch" };
    }
    // Row counts are proof that a migration or full rewrite landed completely.
    // A delta write does not restate them, so on the fast path they are only
    // checked when the manifest claims to be counting.
    if (
      countsAlwaysAuthoritative ||
      (options.validateCounts === true && manifest.countsAuthoritative === true)
    ) {
      for (const spec of COLLECTION_SPECS) {
        const collection = collectionFromComponents(components, spec);
        const expectedCount = manifest[spec.countField];
        // A collection introduced by a newer row layout is still authoritative
        // in its old flat row. Its old manifest cannot carry the new count yet;
        // the first write performs a full migration and starts doing so.
        if (!Number.isSafeInteger(expectedCount) && collectionUsesFallback(components, spec)) {
          continue;
        }
        // A collection added after the save was written has no row and no count
        // in it, and no older layout to fall back to. An old manifest that lacks
        // the count field and holds no rows for the collection is an empty
        // collection, not a damaged save. Rows without a count still fail.
        if (
          spec.introducedLater === true &&
          !hasOwn(manifest, spec.countField) &&
          isRecord(collection) &&
          Object.keys(collection).length === 0
        ) {
          continue;
        }
        if (
          !Number.isSafeInteger(expectedCount) ||
          expectedCount < 0 ||
          !isRecord(collection) ||
          Object.keys(collection).length !== expectedCount
        ) {
          // Fewer rows than the manifest counts, beside a meta row of the new layout, is a conversion
          // that did not land whole (the older rows it replaced are gone): torn. More rows than counted
          // is a damaged count on a world that is all there, and keeps its older handling.
          return { valid: false, reason: `${spec.stateKey} count mismatch`,
            torn: Boolean(rowSplitRevision && components.meta.rowSplitRevision !== undefined &&
              Number.isSafeInteger(expectedCount) && isRecord(collection) &&
              Object.keys(collection).length < expectedCount) };
        }
      }
    }
    // A main row that names a cold revision needs that cold row: without it the record would load
    // without its skills, fits or route (b29 L11 step 2c). Cold rows without a main row are leftovers of
    // a removal and harmless; the next full rewrite drops them.
    for (const spec of COLLECTION_SPECS) {
      if (!hasColdRow(spec)) continue;
      const coldGroup = components.coldGroups && isRecord(components.coldGroups[spec.stateKey])
        ? components.coldGroups[spec.stateKey] : {};
      for (const [entityID, row] of Object.entries(collectionFromComponents(components, spec))) {
        if (!isRecord(row) || row.coldRev === undefined) continue;
        const cold = coldGroup[entityID];
        if (!isRecord(cold) || cold.coldRev !== row.coldRev) {
          return { valid: false, reason: `${spec.stateKey}.${entityID} cold row missing or out of step`, torn: true };
        }
      }
    }
    // A row that leaves out a mirrored field needs the source row it mirrors (b29 L11 lever A).
    if (COLLECTION_SPECS.some(hasMirror)) {
      const sources = mirrorSourcesFromComponents(components);
      for (const spec of COLLECTION_SPECS) {
        const reason = mirrorTornReason(spec, collectionFromComponents(components, spec), sources);
        if (reason) return { valid: false, reason, torn: true };
      }
    }
    if (options.validateRecords !== false) {
      for (const spec of COLLECTION_SPECS) {
        const validation = validateCollection(
          collectionFromComponents(components, spec),
          spec,
        );
        if (!validation.valid) return validation;
      }
    }
    return { valid: true };
  }

  /**
   * What normalizeState quietly repaired on the way through. It answers with a
   * well-formed state whatever it is handed, so a key that arrived damaged and
   * left as an empty container is invisible in the result - which is why a
   * snapshot that had lost its entire event history still read back as
   * `source: "v2", lastError: null`. This does not change what normalizeState
   * does; it only records that it had to.
   */
  function describeAssemblyCoercions(raw, normalized) {
    const coercions = [];
    for (const key of Object.keys(raw)) {
      if (containerSize(normalized[key]) !== 0) continue;
      const before = containerSize(raw[key]);
      if (before === null) {
        if (raw[key] === undefined) continue;
        coercions.push({
          path: key,
          reason: "VALUE_NOT_A_CONTAINER",
          detail: `${describeValue(raw[key])} replaced with an empty container`,
          rowsLost: 0,
        });
      } else if (before > 0) {
        coercions.push({
          path: key,
          reason: "CONTENTS_DROPPED",
          detail: `${describeValue(raw[key])} normalized to empty`,
          rowsLost: before,
        });
      }
    }
    return coercions;
  }

  function assembleState(components) {
    const raw = { ...(isRecord(components.meta) ? components.meta : {}) };
    delete raw.storageSchemaVersion;
    delete raw.rowSplitRevision;
    for (const row of FLAT_ROWS) {
      const stored = components[row.name];
      // `assemble`: a row that holds a piece of a key another row also holds (the roaming
      // plan's indexes beside its counters) puts that piece back itself.
      if (typeof row.assemble === "function") {
        if (isRecord(stored)) row.assemble(raw, stored);
        continue;
      }
      for (const key of row.keys) {
        if (isRecord(stored) && hasOwn(stored, key)) raw[key] = stored[key];
      }
    }
    for (const spec of COLLECTION_SPECS) {
      let collection = collectionFromComponents(components, spec);
      if (hasColdRow(spec)) {
        const coldGroup = components.coldGroups && isRecord(components.coldGroups[spec.stateKey])
          ? components.coldGroups[spec.stateKey] : {};
        const merged = {};
        for (const [entityID, row] of Object.entries(collection)) merged[entityID] = mergeColdRecord(row, coldGroup[entityID]);
        collection = merged;
      }
      assignCollectionInto(raw, spec, collection);
    }
    // Mirrored fields back from their (now assembled) source records.
    if (COLLECTION_SPECS.some(hasMirror)) {
      const sources = mirrorSourcesFromState(raw);
      for (const spec of COLLECTION_SPECS) {
        if (!hasMirror(spec)) continue;
        assignCollectionInto(raw, spec, mirrorRestoreCollection(spec, readCollectionFrom(raw, spec), sources));
      }
    }
    const normalized = normalizeState(raw);
    lastAssemblyCoercions = [
      ...(Array.isArray(components.coercions) ? components.coercions : []),
      ...describeAssemblyCoercions(raw, normalized),
    ];
    return normalized;
  }

  function inspectSnapshot(options = {}) {
    const components = readComponents();
    const validation = validateComponents(components, {
      validateRecords: options.validateRecords,
      validateCounts: options.validateCounts,
    });
    return {
      ...validation,
      components,
      manifest: components.manifest,
      state: validation.valid && options.includeState !== false
        ? assembleState(components)
        : null,
    };
  }

  function requireSuccessfulWrite(result, pathArg) {
    if (!result || result.success !== true) {
      const error = new Error(
        `${label} persistence write failed at ${pathArg}: ` +
        `${(result && result.errorMsg) || "WRITE_FAILED"}`,
      );
      error.code = (result && result.errorMsg) || code("WRITE_FAILED");
      error.path = pathArg;
      throw error;
    }
    return result;
  }

  // What writeState changed, path -> the stored value before it (null: the path was absent). A save
  // whose own check after the write fails puts these back, so the store holds the previous save and not
  // a torn one that refuses every later write (b29 asm #1, MJW:473). Only set while writeState runs
  // against a snapshot it read whole; the previous values are the rows it read.
  let writeJournal = null;
  function journalRow(pathArg, existed, previous, options = rowWriteOptions) {
    if (!writeJournal || writeJournal.has(pathArg)) return;
    writeJournal.set(pathArg, existed ? { previous, options } : null);
  }
  // The rollback warn: once per reason, then again every ROLLBACK_REWARN_MS while the same failure
  // repeats, with how many saves in a row failed and when a save last landed. A failure that repeats
  // for ever would otherwise print once per persistence interval for ever.
  const ROLLBACK_REWARN_MS = 5 * 60 * 1000;
  let rollbackStreak = null;
  let lastLandedAtMs = null;
  function noteRollback(message, rolledBack, rows) {
    const now = Date.now();
    const key = `${rolledBack}|${message}`;
    if (!rollbackStreak) rollbackStreak = { failures: 0, key: null, warnedAtMs: 0 };
    rollbackStreak.failures += 1;
    if (rollbackStreak.key === key && now - rollbackStreak.warnedAtMs < ROLLBACK_REWARN_MS) return;
    rollbackStreak.key = key;
    rollbackStreak.warnedAtMs = now;
    const landed = lastLandedAtMs === null ? "none since start" : `${Math.round((now - lastLandedAtMs) / 1000)} s ago`;
    warn(`[${errorNamespace}] ${message}; ` + (rolledBack
      ? `the write was rolled back (${rows} row(s)) and the previous save stands`
      : "rolling the write back failed too; the manifest stays building and the next load refuses") +
      ` [saves failed in a row: ${rollbackStreak.failures}; last save that landed: ${landed}].`);
  }
  function rollBackJournal(journal) {
    let failed = 0;
    // Rows first, the manifest LAST and only when every row landed: an old "complete" manifest over
    // half-restored rows would load as a good world. A partial rollback keeps "building" (load refuses; b101 F2).
    const ordered = [...journal].sort((a, b) => (a[0] === paths.manifest ? 1 : 0) - (b[0] === paths.manifest ? 1 : 0));
    for (const [pathArg, entry] of ordered) {
      if (pathArg === paths.manifest && failed > 0) {
        warn(`[${errorNamespace}] Rolling back a failed save: ${failed} row(s) not restored, the manifest stays "building" so the next load refuses.`);
        continue;
      }
      const result = entry
        ? database.write(tableName, pathArg, cloneValue(entry.previous), entry.options)
        : database.remove(tableName, pathArg);
      if (!result || (result.success !== true && !(entry === null && result.errorMsg === "ENTRY_NOT_FOUND"))) {
        failed += 1;
        warn(`[${errorNamespace}] Rolling back a failed save: ${entry ? "restoring" : "removing"} ${pathArg} ` +
          `failed (${(result && result.errorMsg) || "WRITE_FAILED"}).`);
      }
    }
    return failed === 0;
  }

  function writeValueIfChanged(pathArg, currentValue, nextValue, statsKey, stats) {
    if (isDeepStrictEqual(currentValue, nextValue)) return false;
    journalRow(pathArg, currentValue !== undefined, currentValue);
    requireSuccessfulWrite(
      database.write(tableName, pathArg, cloneValue(nextValue), rowWriteOptions),
      pathArg,
    );
    stats[statsKey] += 1;
    stats.totalWrites += 1;
    return true;
  }

  function removeColdRowIfPresent(spec, currentCold, entityID) {
    if (!hasColdRow(spec) || !isRecord(currentCold) || !hasOwn(currentCold, entityID)) return false;
    const coldPath = `${spec.coldPath}/${entityID}`;
    journalRow(coldPath, true, currentCold[entityID]);
    const result = database.remove(tableName, coldPath);
    if (!result || (result.success !== true && result.errorMsg !== "ENTRY_NOT_FOUND")) {
      requireSuccessfulWrite(result, coldPath);
    }
    return true;
  }

  // The record as a main row and a cold row, each written only when it differs from the stored one.
  // A changed cold part bumps coldRev, which the main row carries too, so both land together.
  function upsertSplitEntity(spec, currentCollection, currentCold, entityID, record, stats) {
    const { main, cold } = splitColdRecord(spec, record);
    const storedCold = isRecord(currentCold) ? currentCold[entityID] : undefined;
    let rev = isRecord(storedCold) && Number.isSafeInteger(storedCold.coldRev) ? storedCold.coldRev : 0;
    cold.coldRev = rev;
    let wrote = false;
    if (!isRecord(storedCold) || !isDeepStrictEqual(storedCold, cold)) {
      rev += 1;
      cold.coldRev = rev;
      const coldPath = `${spec.coldPath}/${entityID}`;
      journalRow(coldPath, isRecord(storedCold), storedCold);
      requireSuccessfulWrite(database.write(tableName, coldPath, cloneValue(cold), rowWriteOptions), coldPath);
      if (stats) {
        stats.collections[spec.stateKey].coldUpserts += 1;
        stats.totalWrites += 1;
      }
      wrote = true;
    }
    main.coldRev = rev;
    if (!hasOwn(currentCollection, entityID) || !isDeepStrictEqual(currentCollection[entityID], main)) {
      const entityPath = `${spec.path}/${entityID}`;
      journalRow(entityPath, hasOwn(currentCollection, entityID), currentCollection[entityID]);
      requireSuccessfulWrite(database.write(tableName, entityPath, cloneValue(main), rowWriteOptions), entityPath);
      if (stats) {
        stats.collections[spec.stateKey].upserts += 1;
        stats.totalWrites += 1;
      }
      wrote = true;
    } else if (stats) {
      stats.collections[spec.stateKey].unchanged += 1;
    }
    return wrote;
  }

  function removeEntityIfPresent(spec, currentCollection, entityID, stats, currentCold = null) {
    removeColdRowIfPresent(spec, currentCold, entityID);
    if (!hasOwn(currentCollection, entityID)) return false;
    const entityPath = `${spec.path}/${entityID}`;
    journalRow(entityPath, true, currentCollection[entityID]);
    const result = database.remove(tableName, entityPath);
    if (!result || (result.success !== true && result.errorMsg !== "ENTRY_NOT_FOUND")) {
      requireSuccessfulWrite(result, entityPath);
    }
    stats.collections[spec.stateKey].removals += 1;
    stats.totalRemovals += 1;
    return true;
  }

  function upsertEntityIfChanged(spec, currentCollection, entityID, record, stats, restateMark = null) {
    if (
      hasOwn(currentCollection, entityID) &&
      isDeepStrictEqual(currentCollection[entityID], record)
    ) {
      stats.collections[spec.stateKey].unchanged += 1;
      return false;
    }
    const entityPath = `${spec.path}/${entityID}`;
    journalRow(entityPath, hasOwn(currentCollection, entityID), currentCollection[entityID]);
    requireSuccessfulWrite(
      database.write(tableName, entityPath, cloneValue(record), rowWriteOptions),
      entityPath,
    );
    stats.collections[spec.stateKey].upserts += 1;
    stats.totalWrites += 1;
    // R0 diag (n1): a row a FULL RESTATE writes on its own - it differs from the stored row, yet the caller never named it
    // dirty, so a mutation went unmarked (the class the #617 delta detector exists for). Diag only: it costs one
    // stringify per such row, and only when the diag env is set and the write is a restate.
    if (restateMark !== null && !restateMark.named.has(entityID)) {
      let row = restateMark.classes[spec.stateKey];
      if (!row) row = restateMark.classes[spec.stateKey] = { rows: 0, bytes: 0 };
      row.rows += 1;
      row.bytes += JSON.stringify(record).length;
    }
    return true;
  }

  function makeWriteStats(fullRewrite) {
    const collections = {};
    for (const spec of COLLECTION_SPECS) {
      collections[spec.stateKey] = { upserts: 0, removals: 0, unchanged: 0, coldUpserts: 0 };
    }
    const stats = {
      fullRewrite,
      manifestWrites: 0,
      metaWrites: 0,
      collections,
      totalWrites: 0,
      totalRemovals: 0,
    };
    for (const row of FLAT_ROWS) stats[row.statsKey] = 0;
    return stats;
  }

  function prevalidateWrite(source, plan) {
    for (const spec of COLLECTION_SPECS) {
      // A nullable container that is not there (the roaming plan before any group exists) has no
      // collection to be an object; one that is there must still hold an object.
      const slot = rawCollectionSlot(source, spec);
      if (requireCollectionObject && !isRecord(slot) &&
          !(spec.nullableContainer === true && slot === undefined)) {
        const error = new Error(`${label} ${spec.stateKey} collection must be an object`);
        error.code = code("COLLECTION_INVALID");
        error.collection = spec.stateKey;
        throw error;
      }
      const sourceCollection = readCollectionFrom(source, spec);
      const ids = plan.fullRewrite || spec.autoDiff === true
        ? Object.keys(sourceCollection)
        : [...plan.dirty[spec.stateKey]];
      for (const entityID of ids) {
        const normalizedID = validateEntityKey(entityID);
        if (!hasOwn(sourceCollection, normalizedID)) continue;
        const record = sourceCollection[normalizedID];
        if (
          !isRecord(record) ||
          (spec.keyOnly !== true &&
            String(record[spec.idField] == null ? "" : record[spec.idField]) !== normalizedID)
        ) {
          const error = new Error(
            `${label} ${spec.stateKey}.${normalizedID} does not match ${spec.idField}`,
          );
          error.code = code("RECORD_ID_MISMATCH");
          error.collection = spec.stateKey;
          error.entityID = normalizedID;
          throw error;
        }
      }
      for (const entityID of plan.removed[spec.stateKey]) {
        validateEntityKey(entityID);
      }
    }
  }

  function buildWritePlan(state, options, current, legacy) {
    const deltaOptionNames = COLLECTION_SPECS.flatMap((spec) => [
      spec.dirtyOption,
      spec.removedOption,
    ]);
    const deltaOptionsPresent =
      hasOwn(options, "fullRewrite") ||
      deltaOptionNames.some((optionName) => hasOwn(options, optionName));
    const legacyIsNewer = Boolean(
      current.valid &&
      legacy.exists &&
      legacy.updatedAtMs > current.manifest.snapshotUpdatedAtMs,
    );
    const manifestUpgrade = current.valid && (manifestRequiresUpgrade(current.manifest) ||
      metaLayoutIsStale(current.components.meta));
    const fullRewrite =
      options.fullRewrite === true ||
      !deltaOptionsPresent ||
      !current.valid ||
      legacyIsNewer ||
      manifestUpgrade;
    const dirty = {};
    const removed = {};
    for (const spec of COLLECTION_SPECS) {
      dirty[spec.stateKey] = normalizeIDIterable(options[spec.dirtyOption], spec.dirtyOption);
      removed[spec.stateKey] = normalizeIDIterable(
        options[spec.removedOption],
        spec.removedOption,
      );
    }
    // A reconcile sweep: every stored row this state no longer carries is a
    // removal. Costs a comparison against the rows already read, which is why it
    // is asked for per write rather than done on every one.
    for (const spec of COLLECTION_SPECS) {
      if (!spec.reconcileOption || options[spec.reconcileOption] !== true) continue;
      const sourceCollection = readCollectionFrom(state, spec);
      const currentCollection =
        current.components &&
        current.components.groups &&
        isRecord(current.components.groups[spec.stateKey])
          ? current.components.groups[spec.stateKey]
          : {};
      for (const entityID of Object.keys(currentCollection)) {
        if (!hasOwn(sourceCollection, entityID)) {
          removed[spec.stateKey].add(validateEntityKey(entityID));
        }
      }
    }
    const plan = {
      source: isRecord(state) ? state : buildDefaultState(),
      fullRewrite,
      dirty,
      removed,
      metaDirty: fullRewrite || options.metaDirty !== false,
      migration: !current.valid || legacyIsNewer || manifestUpgrade,
    };
    // A row marked keepOnRequestedRewrite is left alone by a rewrite the caller
    // asked for when the caller also says the row is clean. The stored row is
    // still valid then; restating it is only a cost -- the economy's telemetry
    // row is 4 MB, and its caller restates everything every pulse. A rewrite the
    // snapshot itself forces (migration, upgrade, invalid manifest) still writes it.
    const structuralRewrite = !deltaOptionsPresent || !current.valid || legacyIsNewer || manifestUpgrade;
    for (const row of FLAT_ROWS) {
      const keptClean = row.keepOnRequestedRewrite === true && !structuralRewrite &&
        options[row.dirtyKey] === false;
      plan[row.dirtyKey] = (fullRewrite && !keptClean) || (row.defaultDirty
        ? options[row.dirtyKey] !== false
        : options[row.dirtyKey] === true);
    }
    prevalidateWrite(plan.source, plan);
    return plan;
  }

  /**
   * Can this write be served without reading the whole snapshot? Only if the
   * caller named what changed, a complete manifest already exists, and no older
   * build has written the legacy blob since that manifest was stamped. Anything
   * else falls back to the full-rewrite path, which is allowed to be expensive
   * because it only runs on migration, reset, and startup.
   */
  function planDeltaEligibility(options, legacyPath) {
    if (!deltaFastPath) return { eligible: false, manifest: null };
    const deltaOptionNames = COLLECTION_SPECS.flatMap((spec) => [
      spec.dirtyOption,
      spec.removedOption,
    ]);
    if (
      options.fullRewrite === true ||
      !deltaOptionNames.some((optionName) => hasOwn(options, optionName))
    ) {
      return { eligible: false, manifest: null };
    }
    const manifest = readPath(paths.manifest).data;
    if (
      !isRecord(manifest) ||
      manifest.storageSchemaVersion !== storageSchemaVersion ||
      manifest.status !== "complete" ||
      !Number.isSafeInteger(manifest.snapshotUpdatedAtMs) ||
      manifestRequiresUpgrade(manifest)
    ) {
      return { eligible: false, manifest: null };
    }
    const legacyStamp = readLegacyUpdatedAtMs(legacyPath);
    if (legacyStamp.exists && legacyStamp.updatedAtMs > manifest.snapshotUpdatedAtMs) {
      return { eligible: false, manifest: null };
    }
    if (rowSplitRevision && readPath(`${paths.meta}/rowSplitRevision`).data !== rowSplitRevision) {
      return { eligible: false, manifest: null };
    }
    return { eligible: true, manifest };
  }

  /**
   * Restate ONE row that the stored snapshot already holds, without the whole-snapshot
   * pass writeState makes. A caller that must make a single record durable before it
   * acts on it (the mining intent a source debit is keyed to) cannot afford to rewrite
   * and re-read a population-sized snapshot per record. Counts, meta and manifest stay
   * valid because no row appears or disappears; a row that is not stored yet, an
   * incomplete manifest or an id mismatch answers `success: false` and the caller
   * falls back to writeState.
   */
  function writeStoredEntityRow(stateKey, entityID, record) {
    const spec = COLLECTION_SPECS.find((candidate) => candidate.stateKey === stateKey);
    const manifest = readPath(paths.manifest).data;
    if (
      !spec || !isRecord(record) || !isRecord(manifest) ||
      manifest.storageSchemaVersion !== storageSchemaVersion || manifest.status !== "complete" ||
      manifestRequiresUpgrade(manifest) ||
      (spec.keyOnly !== true && String(record[spec.idField]) !== String(entityID))
    ) {
      return { success: false, errorMsg: code("ROW_WRITE_UNAVAILABLE") };
    }
    const entityPath = `${spec.path}/${validateEntityKey(entityID)}`;
    const stored = readPath(entityPath);
    if (!stored.exists) return { success: false, errorMsg: code("ROW_NOT_STORED") };
    if (hasColdRow(spec)) {
      // The main and cold rows of one record, in this one call (one flush transaction).
      const id = validateEntityKey(entityID);
      const coldStored = readPath(`${spec.coldPath}/${id}`);
      try {
        const wrote = upsertSplitEntity(spec, { [id]: stored.data },
          coldStored.exists ? { [id]: coldStored.data } : {}, id, record, null);
        return { success: true, unchanged: !wrote };
      } catch (error) {
        return { success: false, errorMsg: error.code || code("WRITE_FAILED"), error };
      }
    }
    try {
      if (isDeepStrictEqual(stored.data, record)) return { success: true, unchanged: true };
      requireSuccessfulWrite(
        database.write(tableName, entityPath, cloneValue(record), rowWriteOptions),
        entityPath,
      );
    } catch (error) {
      return { success: false, errorMsg: error.code || code("WRITE_FAILED"), error };
    }
    return { success: true, unchanged: false };
  }

  function writeState(state, options = {}, legacyPath) {
    const delta = planDeltaEligibility(options, legacyPath);
    const legacy = delta.eligible
      ? { exists: false, raw: null, updatedAtMs: 0 }
      : readLegacySnapshot(legacyPath);
    const current = delta.eligible
      ? {
        valid: true,
        manifest: delta.manifest,
        components: { manifest: delta.manifest, groups: {} },
      }
      : inspectSnapshot({ includeState: false, validateRecords: false });
    // A torn save is never written over, whoever asks (see readSnapshot): the write would be a full
    // rewrite from whatever state the caller holds, and the rows it replaces are the only copy.
    if (current.torn === true) {
      return { success: false, errorMsg: code("ROW_SPLIT_TORN"), storage: "v2", torn: true };
    }
    // A start that refused a cut-off save holds no real state: its save must not "heal" the rows with defaults.
    if (current.cutOff === true && cutOffRefusedAtLoad) {
      return { success: false, errorMsg: code("ROW_SPLIT_TORN"), storage: "v2", torn: true };
    }
    let plan;
    try {
      plan = buildWritePlan(state, options, current, legacy);
      if (delta.eligible) {
        // Now that the change-set is known, fetch exactly those rows.
        current.components = readTouchedComponents(delta.manifest, plan);
      }
    } catch (error) {
      return {
        success: false,
        errorMsg: error.code || code("PLAN_FAILED"),
        error,
      };
    }

    const stats = makeWriteStats(plan.fullRewrite);
    // R0 diag (n1, EVEJS_DELETE_KEY_CLASSES=1, diag-only): a full restate's per-class count of rows it wrote that the caller
    // never named dirty (a row that DIFFERS from the stored one yet carried no delta mark = an unmarked mutation), and the
    // batch's restate reason. One info line per write; nothing is written or compared differently.
    const r0Diag = process.env.EVEJS_DELETE_KEY_CLASSES === "1";
    const r0Classes = r0Diag ? {} : null;
    const r0Reason = String(options.diagRestateReason || (plan.fullRewrite ? "full-rewrite" : "delta")).slice(0, 32);
    const previousManifest = current.components.manifest;
    // The first save over a complete snapshot of an older layout.
    const conversionStartedAtMs = Date.now();
    let conversion = null;
    if (rowSplitRevision && plan.fullRewrite && current.valid === true &&
        (previousManifest.rowSplitRevision !== rowSplitRevision ||
          metaLayoutIsStale(current.components.meta))) {
      try {
        conversion = describeConversion(current.components, plan.source);
      } catch (error) {
        // The log line is a courtesy; the conversion itself does not depend on it.
        warn(`[${errorNamespace}] Row split (layout ${rowSplitRevision}): could not describe the conversion: ${error.message}`);
      }
    }
    const generation = Math.max(
      0,
      Math.trunc(Number(previousManifest && previousManifest.generation) || 0),
    ) + 1;
    const snapshotUpdatedAtMs = Math.max(
      0,
      Math.trunc(Number(plan.source.updatedAtMs) || 0),
    );
    const batchToken =
      `${batchTokenPrefix}-${snapshotUpdatedAtMs}-${generation}-${nextBatchSequence++}`;
    // A full rewrite restates every row, so it publishes counts and is only
    // readable once it completes. A delta leaves the previous manifest's
    // status alone until the end, so a crash mid-delta still reads as complete
    // - which is correct, because every row it did write is individually valid.
    const stageManifest = plan.fullRewrite || stageManifestOnEveryWrite;
    const buildingManifest = {
      storageSchemaVersion,
      ...(isRecord(manifestExtras) ? manifestExtras : {}),
      status: stageManifest ? "building" : "complete",
      countsAuthoritative: false,
      generation,
      batchToken,
      snapshotUpdatedAtMs,
      writtenAtMs: Date.now(),
    };

    // A delta on the fast path read only the rows it touches, so it has no whole previous save to put
    // back; it is also never checked after the write (see `staged`).
    const journal = delta.eligible ? null : new Map();
    writeJournal = journal;
    try {
      // The "building" marker only exists to make a full rewrite atomic: it
      // makes the snapshot unreadable until every row lands. A delta needs no
      // such window - each row it writes is independently valid - so it writes
      // the manifest once, at the end. A caller that re-reads everything anyway
      // stages on every write, because a delta of its own that dies half way is
      // better read as unfinished than as a complete snapshot with a stale meta
      // row in front of freshly written entity rows.
      journalRow(paths.manifest, isRecord(previousManifest), previousManifest, { force: true });
      if (stageManifest) {
        requireSuccessfulWrite(
          database.write(tableName, paths.manifest, buildingManifest, { force: true }),
          paths.manifest,
        );
        stats.manifestWrites += 1;
        stats.totalWrites += 1;
      }

      const mirrorSources = COLLECTION_SPECS.some(hasMirror) ? mirrorSourcesAfterWrite(plan, current) : null;
      // The source rows as stored before this write: what a marker row has loaded with until now. The
      // write helpers never change current.components, so this needs no copy.
      const storedMirrorSources = mirrorSources ? mirrorSourcesFromComponents(current.components) : null;
      for (const spec of COLLECTION_SPECS) {
        const sourceCollection = readCollectionFrom(plan.source, spec);
        const currentCollection = current.components.groups[spec.stateKey] || {};
        const currentCold = hasColdRow(spec)
          ? (current.components.coldGroups && current.components.coldGroups[spec.stateKey]) || {}
          : null;
        const removedIDs = plan.removed[spec.stateKey];
        // An autoDiff collection is compared in full on every write: its owner does not
        // name what changed, and a mutation nobody named must not be a lost write.
        const compareAll = plan.fullRewrite || spec.autoDiff === true;
        // R0 diag: a restate counts the rows it rewrites that the caller did not name (autoDiff collections are compared in
        // full by design on every write, so they are never "restate-only").
        const restateMark = r0Diag && plan.fullRewrite && spec.autoDiff !== true
          ? { named: plan.dirty[spec.stateKey], classes: r0Classes }
          : null;
        let dirtyIDs = compareAll
          ? new Set(Object.keys(sourceCollection))
          : plan.dirty[spec.stateKey];
        const mirrorOrphans = [];
        if (hasMirror(spec) && !compareAll) {
          // b29 L11 lever A: stored rows mirroring a source that is gone or written now are compared too.
          const scanStartedAt = performance.now();
          const changedSources = {};
          for (const mirror of spec.mirrorFields) {
            const from = COLLECTION_SPECS.find((candidate) => candidate.stateKey === mirror.from);
            changedSources[mirror.from] = from.autoDiff === true ? true : plan.dirty[mirror.from];
          }
          const dependents = mirrorDependentIDs(spec, currentCollection, sourceCollection, mirrorSources, changedSources,
            mirrorOrphans);
          if (dependents.length > 0) dirtyIDs = new Set([...dirtyIDs, ...dependents]);
          stats.mirrorScanMs = (stats.mirrorScanMs || 0) + (performance.now() - scanStartedAt);
          stats.mirrorDependents = (stats.mirrorDependents || 0) + dependents.length;
        }

        if (compareAll) {
          for (const entityID of Object.keys(currentCollection)) {
            if (!hasOwn(sourceCollection, entityID)) {
              removeEntityIfPresent(spec, currentCollection, entityID, stats, currentCold);
            }
          }
          // Cold rows left over without a record (a removal torn off its main row): dropped here.
          if (currentCold) {
            for (const entityID of Object.keys(currentCold)) {
              if (!hasOwn(sourceCollection, entityID)) removeColdRowIfPresent(spec, currentCold, entityID);
            }
          }
        }

        for (const entityID of dirtyIDs) {
          if (removedIDs.has(entityID)) continue;
          if (!hasOwn(sourceCollection, entityID)) {
            removeEntityIfPresent(spec, currentCollection, entityID, stats, currentCold);
            continue;
          }
          const record = mirrorSources
            ? mirrorStoredForm(spec, sourceCollection[entityID], mirrorSources)
            : sourceCollection[entityID];
          if (currentCold) {
            upsertSplitEntity(spec, currentCollection, currentCold, entityID, record, stats);
            continue;
          }
          upsertEntityIfChanged(
            spec,
            currentCollection,
            entityID,
            record,
            stats,
            restateMark,
          );
        }

        // A stored row the state no longer carries (and nobody removed) keeps its marker; if this write
        // takes its source row away, the row is restated with the value it loaded with until now.
        for (const entityID of mirrorOrphans) {
          if (removedIDs.has(entityID) || dirtyIDs.has(entityID)) continue;     // removed by this pass
          const row = currentCollection[entityID];
          const full = currentCold ? mergeColdRecord(row, currentCold[entityID]) : row;
          const record = mirrorRestoreCollection(spec, { [entityID]: full }, storedMirrorSources)[entityID];
          for (const mirror of spec.mirrorFields) delete record[mirror.marker];
          if (currentCold) {
            upsertSplitEntity(spec, currentCollection, currentCold, entityID, record, stats);
          } else {
            upsertEntityIfChanged(spec, currentCollection, entityID, record, stats);
          }
        }

        for (const entityID of removedIDs) {
          removeEntityIfPresent(spec, currentCollection, entityID, stats, currentCold);
        }
      }

      if (plan.metaDirty) {
        writeValueIfChanged(
          paths.meta,
          current.components.meta,
          buildMeta(plan.source),
          "metaWrites",
          stats,
        );
      }
      for (const row of FLAT_ROWS) {
        if (!plan[row.dirtyKey]) continue;
        writeValueIfChanged(
          paths[row.name],
          current.components[row.name],
          buildFlatRow(row, plan.source),
          row.statsKey,
          stats,
        );
      }

      // Re-reading every row to prove the snapshot landed is only affordable on
      // the rare paths. A delta on the fast path trusts the per-row write results
      // it already checked.
      const staged = !deltaFastPath || plan.fullRewrite || plan.migration
        ? readComponents()
        : null;
      if (staged && (plan.fullRewrite || plan.migration)) {
        for (const spec of COLLECTION_SPECS) {
          const validation = validateCollection(staged.groups[spec.stateKey], spec);
          if (!validation.valid) {
            const error = new Error(validation.reason);
            error.code = code("STAGED_COLLECTION_INVALID");
            throw error;
          }
        }
      }

      const completeManifest = {
        ...buildingManifest,
        status: "complete",
        countsAuthoritative: countsAlwaysAuthoritative || plan.fullRewrite,
        snapshotUpdatedAtMs: staged
          ? stampOf(staged)
          : snapshotUpdatedAtMs,
        completedAtMs: Date.now(),
      };
      if (staged && (countsAlwaysAuthoritative || plan.fullRewrite)) {
        for (const spec of COLLECTION_SPECS) {
          completeManifest[spec.countField] =
            Object.keys(staged.groups[spec.stateKey] || {}).length;
        }
      }
      requireSuccessfulWrite(
        database.write(tableName, paths.manifest, completeManifest, { force: true }),
        paths.manifest,
      );
      stats.manifestWrites += 1;
      stats.totalWrites += 1;

      if (staged) {
        const completed = inspectSnapshot({
          includeState: false,
          validateRecords: false,
          validateCounts: true,
        });
        if (!completed.valid) {
          const error = new Error(
            `${label} V2 snapshot failed validation: ${completed.reason}`,
          );
          error.code = code("SNAPSHOT_INVALID");
          error.reason = completed.reason;
          error.torn = completed.torn === true;
          throw error;
        }
      }

      if (conversion) reportConversion(conversion, conversionStartedAtMs);
      if (r0Diag && (plan.fullRewrite || options.diagRestateReason !== undefined)) {
        let rows = 0, bytes = 0;
        const classes = [];
        for (const [stateKey, value] of Object.entries(r0Classes)) {
          rows += value.rows; bytes += value.bytes;
          classes.push(`${stateKey}:${value.rows}/${value.bytes}`);
        }
        info(`[${errorNamespace}] diag-restate table=${tableName} reason=${r0Reason} fullRewrite=${plan.fullRewrite}` +
          ` restateOnlyRows=${rows} restateOnlyBytes=${bytes} classes=${classes.join(",") || "none"} totalWrites=${stats.totalWrites}`);
      }
      rollbackStreak = null;
      lastLandedAtMs = Date.now();
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        source: plan.migration ? "v2-migration-staged" : "v2-delta-staged",
        lastBatchToken: batchToken,
        lastGeneration: generation,
        lastSnapshotUpdatedAtMs: completeManifest.snapshotUpdatedAtMs,
        lastWriteStats: cloneValue(stats),
        lastError: null,
      };
      return {
        success: true,
        errorMsg: null,
        storage: "v2",
        migration: plan.migration,
        fullRewrite: plan.fullRewrite,
        batchToken,
        generation,
        snapshotUpdatedAtMs: completeManifest.snapshotUpdatedAtMs,
        stats,
      };
    } catch (error) {
      writeJournal = null;
      // A save that fails its own check after the write is put back: the store holds the previous save,
      // the caller keeps what it meant to write and retries. Left in place it would read as torn and
      // refuse every later write and the next start (b29 asm #1, MJW:473).
      let rolledBack = false;
      // A throw after the "building" manifest went into the cache puts the previous save back, not only
      // SNAPSHOT_INVALID: a cut-off save (unserialisable record, staged check, row WRITE_ERROR) would
      // otherwise leave "building" for the next flush to commit (b101 PF1/PL-02). NOT rolled back: a lapsed
      // lease (the rollback writes throw too) and economy fast-path deltas (no journal); the load refusal
      // of a "building" manifest with rows catches those. The rollback itself may throw: "not rolled back",
      // never a second escape from this handler.
      if (journal) {
        try {
          rolledBack = rollBackJournal(journal);
        } catch (rollbackError) {
          rolledBack = false;
          warn(`[${errorNamespace}] Rolling back a failed save threw: ${rollbackError.message}`);
        }
        noteRollback(error.message, rolledBack, journal.size);
      }
      if (conversion) {
        warn(
          `[${errorNamespace}] Row split (layout ${rowSplitRevision}) failed: ` +
          `${error.code || error.message}. The save stays in its previous layout and the next save retries.`,
        );
      }
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        source: "v2-write-failed",
        lastBatchToken: batchToken,
        lastGeneration: generation,
        lastSnapshotUpdatedAtMs: snapshotUpdatedAtMs,
        lastWriteStats: cloneValue(stats),
        lastError: error.code || error.message || code("WRITE_FAILED"),
      };
      return {
        success: false,
        errorMsg: error.code || code("WRITE_FAILED"),
        error,
        rolledBack,
        storage: "v2",
        migration: plan.migration,
        fullRewrite: plan.fullRewrite,
        batchToken,
        generation,
        stats,
      };
    } finally {
      writeJournal = null;
    }
  }

  /**
   * One warn line per damaged read, and a summary on the persistence status so
   * `getPersistenceStatus()` stops describing a world that lost its event
   * history in exactly the words a healthy one uses. Returns null when the read
   * was clean, so the key reads as a plain "did anything get repaired".
   */
  function reportCoercions(coercions) {
    if (!Array.isArray(coercions) || coercions.length === 0) return null;
    const rowsLost = coercions.reduce((total, item) => total + (item.rowsLost || 0), 0);
    warn(
      `[${errorNamespace}] The V2 snapshot was repaired on read: ` +
      `${coercions.map((item) => `${item.path} (${item.detail})`).join(", ")}. ` +
      `${rowsLost} stored row(s) did not survive. The state is well-formed and ` +
      "the server will run, but that data is gone.",
    );
    return {
      atMs: Date.now(),
      rowsLost,
      paths: coercions.map((item) => item.path),
      details: cloneValue(coercions),
    };
  }

  /**
   * The split snapshot wins whenever it is valid and the legacy blob is not
   * newer than it. A legacy blob that IS newer means an older build ran against
   * this store after the migration, so its writes are the truth and the next
   * write re-migrates from them.
   */
  function readSnapshot(legacyPath) {
    const legacy = readLegacySnapshot(legacyPath);
    const snapshot = inspectSnapshot({ includeState: false, validateCounts: true });
    if (
      snapshot.valid &&
      (!legacy.exists || legacy.updatedAtMs <= snapshot.manifest.snapshotUpdatedAtMs)
    ) {
      if (rowSplitRevision && snapshot.manifest.rowSplitRevision === rowSplitRevision &&
          metaLayoutIsStale(snapshot.components.meta)) {
        warn(
          `[${errorNamespace}] Row split (layout ${rowSplitRevision}): found a half-converted save (new manifest, ` +
          "older meta row). Loading the older rows, which hold everything; the next save converts again.",
        );
      }
      const state = assembleState(snapshot.components);
      cutOffRefusedAtLoad = false;
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        source: "v2",
        lastBatchToken: snapshot.manifest.batchToken || null,
        lastGeneration: Math.max(0, Number(snapshot.manifest.generation) || 0),
        lastSnapshotUpdatedAtMs: snapshot.manifest.snapshotUpdatedAtMs,
        lastError: null,
        lastCoercion: reportCoercions(lastAssemblyCoercions),
      };
      return { source: "v2", state };
    }
    if ((rowSplitRevision || snapshot.newerBuild === true) && snapshot.torn === true) {
      // FAIL CLOSED. Answering with the legacy copy or defaults would hand the caller a world that is
      // not the saved one, and the caller's next save would write it over the real rows. Nothing is
      // loaded and nothing is written; the operator restores the backup.
      if (lastRefusalLogged !== snapshot.reason) {
        lastRefusalLogged = snapshot.reason;
        log && typeof log.error === "function" && log.error(snapshot.newerBuild === true
          ? `[${errorNamespace}] The saved rows were written by a newer build (${snapshot.reason}). ` +
            "Refusing to load defaults over them and refusing to save: run that build, or restore the game " +
            "store (gamestore.sqlite and its -wal/-shm) from the backup taken before it first started."
          : `[${errorNamespace}] Row split (layout ${rowSplitRevision}): the saved rows are torn between two layouts (` +
          `${snapshot.reason}). Refusing to load defaults over them and refusing to save: restore the game ` +
          "store (gamestore.sqlite and its -wal/-shm) from the backup taken before this version's first start.",
        );
      }
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        source: "refused",
        lastError: snapshot.reason,
        lastCoercion: null,
      };
      return { source: "refused", state: null, reason: snapshot.reason, torn: true };
    }
    // A save cut off after its "building" manifest, with rows on disk: those rows are the saved world and
    // neither the legacy blob nor defaults may stand in for it (b101 PF1/PL-02). Refuse like a torn save,
    // on LOAD only: a running process still heals with its next full rewrite (writeState is unchanged).
    if (rowSplitRevision && snapshot.cutOff === true) {
      cutOffRefusedAtLoad = true;
      if (lastRefusalLogged !== snapshot.reason) {
        lastRefusalLogged = snapshot.reason;
        log && typeof log.error === "function" && log.error(
          `[${errorNamespace}] The last save was cut off before it finished (${snapshot.reason}) and the saved ` +
          "rows are still on disk. Refusing to load defaults or the legacy copy over them: restore the game " +
          "store (gamestore.sqlite and its -wal/-shm) from the backup taken before the last start.",
        );
      }
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        source: "refused",
        lastError: snapshot.reason,
        lastCoercion: null,
      };
      return { source: "refused", state: null, reason: snapshot.reason, torn: true };
    }
    if (rowSplitRevision && !snapshot.valid &&
        /row split|row missing|count mismatch/.test(String(snapshot.reason))) {
      warn(
        `[${errorNamespace}] Row split (layout ${rowSplitRevision}): the saved rows were refused (` +
        `${snapshot.reason}); loading ${legacy.exists ? "the legacy copy" : "defaults"} instead.`,
      );
    }
    lastPersistenceStatus = {
      ...lastPersistenceStatus,
      source: legacy.exists ? "legacy" : "default",
      lastSnapshotUpdatedAtMs: legacy.updatedAtMs,
      lastError: snapshot.valid ? null : snapshot.reason,
      // The V2 snapshot was not the answer here, so nothing was assembled from
      // it and any repair recorded against an earlier read no longer applies.
      lastCoercion: null,
    };
    return {
      source: legacy.exists ? "legacy" : "default",
      state: legacy.exists ? legacy.raw : null,
      reason: snapshot.valid ? null : snapshot.reason,
    };
  }

  function removeSnapshot(legacyPath) {
    const components = readComponents();
    const stats = { removedRows: 0, missingRows: 0 };
    const removePath = (pathArg) => {
      const result = database.remove(tableName, pathArg);
      if (result && result.success === true) {
        stats.removedRows += 1;
        return;
      }
      if (result && MISSING.includes(result.errorMsg)) {
        stats.missingRows += 1;
        return;
      }
      requireSuccessfulWrite(result, pathArg);
    };
    try {
      // Invalidate the manifest first so an interrupted removal can only fall
      // back to the untouched legacy image, never to half a snapshot.
      removePath(paths.manifest);
      for (const spec of COLLECTION_SPECS) {
        for (const entityID of Object.keys(components.groups[spec.stateKey] || {})) {
          removePath(`${spec.path}/${validateEntityKey(entityID)}`);
        }
        if (hasColdRow(spec)) {
          for (const entityID of Object.keys(components.coldGroups[spec.stateKey] || {})) {
            removePath(`${spec.coldPath}/${validateEntityKey(entityID)}`);
          }
        }
      }
      removePath(paths.meta);
      for (const row of FLAT_ROWS) removePath(paths[row.name]);
      if (legacyPath) removePath(legacyPath);
      return { success: true, errorMsg: null, stats };
    } catch (error) {
      return {
        success: false,
        errorMsg: error.code || code("REMOVE_FAILED"),
        error,
        stats,
      };
    }
  }

  function getPersistenceStatus() {
    return cloneValue(lastPersistenceStatus);
  }

  /**
   * Record the outcome of the caller's own durable flush. The rows are written
   * by the time a flush is asked for, so this only moves the status from
   * "staged" to "durable" -- the difference between "the write returned" and
   * "the write survives a kill -9".
   */
  function markFlushResult(result) {
    if (result && result.success === true) {
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        source: String(lastPersistenceStatus.source || "").replace("-staged", "-durable"),
        lastError: null,
      };
    } else {
      lastPersistenceStatus = {
        ...lastPersistenceStatus,
        lastError: (result && result.errorMsg) || code("FLUSH_FAILED"),
      };
    }
    return result;
  }

  return {
    COLLECTION_SPECS,
    markFlushResult,
    assembleState,
    buildMeta,
    getPersistenceStatus,
    inspectSnapshot,
    normalizeIDIterable,
    readComponents,
    readLegacySnapshot,
    readSnapshot,
    removeSnapshot,
    validateCollection,
    validateComponents,
    validateEntityKey,
    writeState,
    writeStoredEntityRow,
    _internals: { buildWritePlan, readPath },
  };
}

module.exports = {
  createSplitStorage,
  completeCollectionSpec,
  collectionOptionName,
  // How a load puts a stored row back together (cold sibling row, mirrored fields). Pure; exported so a
  // reader outside the store (a read-only test process) rebuilds records exactly as the load does.
  rowCodec: Object.freeze({ mergeColdRecord, mirrorRestoreCollection }),
};
