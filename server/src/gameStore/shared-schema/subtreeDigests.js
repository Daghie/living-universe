// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// Digests of the parts of a change-aware typed row, from the exact document text
// the store saves. The row's write trigger keeps the digests it was last saved
// with and rewrites only the parts whose digest changed. Equal text means equal
// content, so a part is skipped only when its text is byte-for-byte unchanged.
// The text is scanned, not parsed, so integers above 2^53 keep their digits.

const crypto = require("node:crypto");
const { dungeonInstanceDigestPlan } = require("./dungeonSchema");
const { miningSystemDigestPlan } = require("./miningSchemas");
const { corporationRuntimeDigestPlan } = require("./corporationRuntimeSchema");
const { walletCorporationDigestPlan } = require("./walletSchema");

const QUOTE = 34;
const BACKSLASH = 92;

function isSpace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipSpace(text, index) {
  while (index < text.length && isSpace(text.charCodeAt(index))) index += 1;
  return index;
}

// The index after the string that opens at `index`.
function stringEnd(text, index) {
  for (let i = index + 1; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === BACKSLASH) i += 1;
    else if (code === QUOTE) return i + 1;
  }
  throw new Error("Unterminated JSON string");
}

// The index after the value that starts at `index`.
function valueEnd(text, index) {
  const first = text.charCodeAt(index);
  if (first === QUOTE) return stringEnd(text, index);
  if (first === 123 || first === 91) {
    let depth = 0;
    for (let i = index; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === QUOTE) i = stringEnd(text, i) - 1;
      else if (code === 123 || code === 91) depth += 1;
      else if (code === 125 || code === 93) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    throw new Error("Unterminated JSON container");
  }
  let i = index;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 44 || code === 125 || code === 93 || isSpace(code)) break;
    i += 1;
  }
  if (i === index) throw new Error("Missing JSON value");
  return i;
}

// Calls visit(key, valueStart, valueEnd) for each member of the object at `index`.
function eachMember(text, index, visit) {
  let i = skipSpace(text, index + 1);
  if (text.charCodeAt(i) === 125) return;
  for (;;) {
    if (text.charCodeAt(i) !== QUOTE) throw new Error("Expected a JSON key");
    const keyEnd = stringEnd(text, i);
    const raw = text.slice(i + 1, keyEnd - 1);
    const key = raw.includes("\\") ? JSON.parse(text.slice(i, keyEnd)) : raw;
    i = skipSpace(text, keyEnd);
    if (text.charCodeAt(i) !== 58) throw new Error("Expected a JSON colon");
    const start = skipSpace(text, i + 1);
    const end = valueEnd(text, start);
    visit(key, start, end);
    i = skipSpace(text, end);
    const code = text.charCodeAt(i);
    if (code === 125) return;
    if (code !== 44) throw new Error("Expected a JSON comma");
    i = skipSpace(text, i + 1);
  }
}

function digest(text) {
  return crypto.createHash("sha256").update(text).digest("base64");
}

// A member kept in place (nestedRecordSql memberInPlaceChild): one digest per entry of each map child
// ("<base><child>/<entry>") and one per other child ("<base><child>"). An entry key the SQL cannot carry gets none.
function collectInPlaceMember(text, index, inPlace, base, digests) {
  if (text.charCodeAt(index) !== 123) return;
  eachMember(text, index, (name, start, end) => {
    if (inPlace.maps.includes(name)) {
      if (text.charCodeAt(start) !== 123) return;
      eachMember(text, start, (entry, entryStart, entryEnd) => {
        if (!/[/"'\\]/.test(entry)) digests[`${base}${name}/${entry}`] = digest(text.slice(entryStart, entryEnd));
      });
    } else if (inPlace.whole.includes(name)) digests[`${base}${name}`] = digest(text.slice(start, end));
  });
}

function collect(text, index, plan, prefix, digests) {
  // Opt-in roots: one digest of the members no field or child owns (the extension fragment), in document order, under "$ext".
  const extensionParts = plan.extensions && prefix === "" ? [] : null;
  eachMember(text, index, (key, start, end) => {
    const child = Object.hasOwn(plan.children, key) ? plan.children[key] : undefined;
    if (child === undefined && !plan.fields.includes(key)) {
      if (extensionParts) extensionParts.push(`${JSON.stringify(key)}:${text.slice(start, end)}`);
      return;
    }
    digests[prefix + key] = digest(text.slice(start, end));
    if (child && child.members) {
      // LU seam: one digest per member ("<key>/<member>"); a member key the SQL path cannot carry gets none,
      // which the trigger reads as changed.
      if (text.charCodeAt(start) === 123) {
        eachMember(text, start, (member, memberStart, memberEnd) => {
          if (/[/"'\\]/.test(member)) return;
          if (child.inPlace) collectInPlaceMember(text, memberStart, child.inPlace, `${prefix}${key}/${member}/`, digests);
          else digests[`${prefix}${key}/${member}`] = digest(text.slice(memberStart, memberEnd));
        });
      }
    } else if (child && text.charCodeAt(start) === 123) collect(text, start, child, `${prefix}${key}/`, digests);
  });
  if (extensionParts) digests.$ext = digest(extensionParts.join(","));
}

const tables = new Map([["dungeonRuntimeState", dungeonInstanceDigestPlan()], ["miningRuntimeState", miningSystemDigestPlan()],
  ["corporationRuntime", corporationRuntimeDigestPlan()],
  ["walletAuthorityState", walletCorporationDigestPlan()]]);

function hasSubtreeDigests(table) {
  return tables.has(table);
}

// The digests as JSON text, or null when the row is not change-aware or its text
// cannot be scanned; a save without digests rewrites the whole row.
function subtreeDigests(table, key, json) {
  const entry = tables.get(table);
  if (!entry || typeof json !== "string" || !String(key).startsWith(entry.keyPrefix)) return null;
  const start = skipSpace(json, 0);
  if (json.charCodeAt(start) !== 123) return null;
  try {
    const digests = {};
    collect(json, start, entry.plan, "", digests);
    return JSON.stringify(digests);
  } catch {
    return null;
  }
}

module.exports = { digest, hasSubtreeDigests, subtreeDigests };
