// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const rowSubsplit = require("./rowSubsplit");
const { SEP, MARKER, REVISION } = rowSubsplit;
const mining = "miningRuntimeState";
const systems = "systems";
const structures = "structures";
const miningSpec = rowSubsplit.SPLITS[mining][systems];

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !JSON.isRawJSON(value);
}

function hasMarker(value) {
  return record(value) && Object.hasOwn(value, MARKER);
}

function parse(json) {
  // A legacy token can exceed JavaScript's safe integer range. Keep its exact
  // text when copying rows into a single document for the typed converter.
  return JSON.parse(json, (_key, value, context) => (
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source)
      ? JSON.rawJSON(context.source) : value));
}

function miningError(key, issue) {
  return new Error(`torn legacy mining rows at ${key.replaceAll(SEP, "|")}: ${issue}. Keep the original save.`);
}

function readMiningChunks(rows) {
  const chunksByOwner = new Map();
  for (const { key, json } of rows) {
    const parts = key.split(SEP);
    if (parts[0] !== systems || parts.length <= 2) continue;
    const chunk = rowSubsplit.parseChunkRowKey(key);
    const field = chunk && rowSubsplit.fieldFor(miningSpec, chunk.field);
    if (!field || !chunk.entityKey || !chunk.bucket) throw miningError(key, "unrecognized chunk key");
    const items = parse(json);
    if (!record(items) || Object.keys(items).length === 0 || Object.keys(items).some(id => rowSubsplit.bucketOf(field, id) !== chunk.bucket)) {
      throw miningError(key, "invalid chunk contents or bucket");
    }
    const owner = rowSubsplit.remainderRowKey(systems, chunk.entityKey);
    if (!chunksByOwner.has(owner)) chunksByOwner.set(owner, new Map());
    const fields = chunksByOwner.get(owner);
    if (!fields.has(field.name)) fields.set(field.name, new Map());
    fields.get(field.name).set(chunk.bucket, items);
  }
  return chunksByOwner;
}

function joinLegacyMining(db, { write = false } = {}) {
  const counts = { systemsJoined: 0, chunkRowsFolded: 0, idsMoved: 0 };
  if (!hasTable(db, mining)) return counts;

  const rows = db.prepare(`SELECT key,json FROM ${mining} WHERE key=? OR key>=? AND key<?`).all(systems, systems + SEP, systems + " ");
  const chunksByOwner = readMiningChunks(rows);
  const packed = parse(rows.find(row => row.key === systems)?.json ?? "{}");
  if (!record(packed)) throw miningError(systems, "invalid packed system group");
  const updates = [];
  const chunks = [];
  for (const { key, json } of rows) {
    const [group, owner, ...rest] = key.split(SEP);
    if (group !== systems || !owner || rest.length) continue;
    const source = parse(json);
    const fields = chunksByOwner.get(key);
    if (!fields && (!record(source) || !miningSpec.fields.some(field => hasMarker(source[field.name])))) continue;
    if (!record(source) || Object.hasOwn(packed, owner)) throw miningError(key, "competing packed system or invalid owner row");
    for (const { name } of miningSpec.fields) {
      const marker = source[name];
      if (fields?.has(name) && !hasMarker(marker)) throw miningError(key, `chunks compete with unsplit ${name}`);
      if (hasMarker(marker) && (marker[MARKER] !== REVISION || Object.keys(marker).length !== 1)) {
        throw miningError(key, `invalid ${name} split marker`);
      }
    }
    const joined = rowSubsplit.joinRecord(miningSpec, mining, systems, owner, source, fields);
    for (const [field, buckets] of fields || []) {
      let n = 0;
      for (const [bucket, items] of buckets) {
        for (const [id, value] of Object.entries(items)) {
          if (!Object.hasOwn(joined[field], id) || joined[field][id] !== value) throw miningError(key, `lost or conflicting ${field} item`);
          n++;
        }
        chunks.push(rowSubsplit.chunkRowKey(systems, owner, field, bucket));
      }
      if (Object.keys(joined[field]).length !== n) throw miningError(key, `competing ${field} items`);
      counts.idsMoved += n;
    }
    updates.push([JSON.stringify(joined), key]);
    chunksByOwner.delete(key);
  }
  if (chunksByOwner.size > 0) throw miningError(chunksByOwner.keys().next().value, "chunk rows have no system row");
  if (write && updates.length > 0) {
    db.transaction(() => {
      const update = db.prepare(`UPDATE ${mining} SET json=? WHERE key=?`);
      const remove = db.prepare(`DELETE FROM ${mining} WHERE key=?`);
      for (const args of updates) update.run(...args);
      for (const key of chunks) remove.run(key);
    }).immediate();
  }
  return { ...counts, systemsJoined: updates.length, chunkRowsFolded: chunks.length };
}

function joinLegacyStructures(db, { write = false } = {}) {
  const counts = { structuresJoined: 0, rowsFolded: 0, emptyGroupRewritten: 0 };
  if (!hasTable(db, structures)) return counts;

  const prefix = structures + SEP;
  const rows = db.prepare(`SELECT key,json FROM ${structures} WHERE key=? OR key>=? AND key<?`).all(structures, prefix, structures + " ");
  const entities = rows.filter(row => row.key.startsWith(prefix));
  const group = rows.find(row => row.key === structures);
  const packed = group ? parse(group.json) : [];
  const emptyGroup = record(packed) && Object.keys(packed).length === 0;
  const manifest = db.prepare(`SELECT json FROM ${structures} WHERE key='_splitStorage'`).get();
  if (manifest) {
    const saved = parse(manifest.json);
    if (!record(saved) || saved.status !== "complete") throw new Error("Incomplete legacy structure split save. Keep the original save.");
    if (saved.countsAuthoritative === true && saved.structuresCount !== (entities.length || (Array.isArray(packed) ? packed.length : 0))) {
      throw new Error("Legacy structure count disagrees with its complete split manifest. Keep the original save.");
    }
  }
  if (!Array.isArray(packed) && !emptyGroup) throw new Error("Invalid legacy structure group. Keep the original save.");
  if (entities.length === 0 && !emptyGroup) return counts;
  if (entities.length && (!group || (!emptyGroup && packed.length))) throw new Error("Torn or half-converted legacy structure group. Keep the original save.");

  const members = entities.map(({ key, json }) => {
    const id = key.slice(prefix.length);
    const structure = parse(json);
    if (!/^[1-9][0-9]{0,15}$/.test(id) || !record(structure) || String(structure.structureID) !== id) {
      throw new Error("Legacy structure row key and structureID differ. Keep the original save.");
    }
    return structure;
  }).sort((a, b) => Number(a.structureID) - Number(b.structureID));
  if (write) {
    db.transaction(() => {
      db.prepare(`UPDATE ${structures} SET json=? WHERE key=?`).run(JSON.stringify(members), structures);
      const remove = db.prepare(`DELETE FROM ${structures} WHERE key=?`);
      for (const { key } of entities) remove.run(key);
    }).immediate();
  }
  return { structuresJoined: members.length, rowsFolded: entities.length, emptyGroupRewritten: Number(entities.length === 0) };
}

module.exports = { joinLegacyMining, joinLegacyStructures };
