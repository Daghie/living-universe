"use strict";
/**
 * The one file the panel is allowed to write.
 *
 * WHY THIS BREAKS A RULE ON PURPOSE
 *
 * The panel's contract has been that reading never writes: it opens the game store read-only,
 * every write it performs goes out through the in-server bridge on a short POST allowlist, and it
 * writes no files at all. That is why it can be left open during play. The Author tab needs a
 * document saved into the tree, and the honest resolutions were two -- export it and let the
 * operator save it, or give panel.js one write route confined to a single known directory and say
 * so in the README. This is the second, and this file is the confinement.
 *
 * The path is a constant. Nothing about it is resolved from a request: not the directory, not the
 * filename, not an extension. A traversal has nothing to traverse, because there is no input to
 * traverse with. The *contents* are validated by the server's own validator before anything is
 * written, so the file on disk is never one the server would refuse to load -- an invalid save is
 * a rejection with reasons, not a broken tree discovered at the next world reset.
 *
 * Read-only otherwise, like the rest of this tool: the game store is not touched, and nothing
 * here reaches the running server.
 */

const fs = require("node:fs");
const path = require("node:path");

// Two levels up from tools/lu-monitor/ is the tree that owns this panel, derived exactly as
// panel.js derives it, so the same checkout writes into whichever tree it is installed in.
const TREE_ROOT = path.resolve(__dirname, "..", "..");
const AUTHORED_MODULE = path.join(
  TREE_ROOT, "server", "src", "space", "npc", "ambientTraffic", "authoredMap.js");

// The server's own validator, required rather than reimplemented. The panel and the server
// cannot disagree about what a legal document is, because there is one of them.
const authoredMap = require(AUTHORED_MODULE);

const DOCUMENT_DIR = authoredMap.DOCUMENT_DIR;
const DOCUMENT_PATH = authoredMap.DOCUMENT_PATH;

/**
 * The document on disk, as the Author tab opens it. Never raises: a document that will not parse
 * or will not validate comes back with its errors and the empty document beside them, because the
 * tab is where it gets fixed and a tab that refused to open would be the wrong end of that.
 */
function read() {
  const found = authoredMap.readDocument(DOCUMENT_PATH);
  return {
    available: true,
    present: found.present,
    path: DOCUMENT_PATH,
    schema: authoredMap.SCHEMA,
    layers: authoredMap.LAYERS,
    document: found.document,
    errors: found.errors,
    message: found.message,
  };
}

// Renaming onto a file somebody else has open fails on Windows, and the somebody else is usually
// this panel: `GET /api/authored/map` reads the document, and pressing Save is the request right
// after it. A virus scanner or an editor watching the tree does the same thing. The handle is gone
// in milliseconds, so the honest answer is to wait for it rather than to tell the author their
// save failed -- but only for as long as a save may block the panel's event loop, and only for the
// codes that mean "held open". Anything else is a real failure and is reported on the first try.
const RENAME_HELD_OPEN = ["EPERM", "EACCES", "EBUSY"];
const RENAME_ATTEMPTS = 6;
const RENAME_PAUSE_MS = 25;

// A synchronous pause. `write` is synchronous all the way up to the route handler, so there is no
// await to put here; Atomics.wait blocks without spinning a core the way a busy loop would.
function pause(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function renameWhenFree(temporary, target) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(temporary, target);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS || !RENAME_HELD_OPEN.includes(error.code)) throw error;
      pause(RENAME_PAUSE_MS);
    }
  }
}

/**
 * Save, or refuse and say why.
 *
 * Two files rather than one write: JSON.stringify of a few thousand system IDs is not atomic at
 * the filesystem, and a panel killed halfway through leaves a truncated document that the next
 * world build refuses to load. Written beside the target and renamed, which on both platforms is
 * the one operation that is -- see `renameWhenFree` for what that costs on Windows.
 *
 * LF, two-space indent and a trailing newline: this file is reviewed as a diff, and a document
 * whose line endings follow whichever machine last saved it is a diff nobody can read.
 */
function write(document) {
  const result = authoredMap.validateDocument(document);
  if (!result.valid) {
    return { saved: false, path: DOCUMENT_PATH, errors: result.errors };
  }
  const body = JSON.stringify(document, null, 2).replace(/\r\n/g, "\n") + "\n";
  const temporary = `${DOCUMENT_PATH}.tmp`;
  try {
    fs.mkdirSync(DOCUMENT_DIR, { recursive: true });
    fs.writeFileSync(temporary, body, "utf8");
    renameWhenFree(temporary, DOCUMENT_PATH);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* it may never have been created */ }
    return { saved: false, path: DOCUMENT_PATH, errors: [`could not write: ${error.message}`] };
  }
  return {
    saved: true,
    path: DOCUMENT_PATH,
    errors: [],
    revision: document.revision,
    bytes: Buffer.byteLength(body),
  };
}

// One line for the console at startup, so the operator is told where the write route points
// before anybody presses Save rather than after.
function describe() {
  return `authored map: ${DOCUMENT_PATH}` +
    (fs.existsSync(DOCUMENT_PATH) ? "" : " (not written yet)");
}

module.exports = { DOCUMENT_DIR, DOCUMENT_PATH, authoredMap, read, write, describe };
