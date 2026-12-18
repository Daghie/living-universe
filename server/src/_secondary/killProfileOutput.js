"use strict";

// A dedicated byte cap is needed here: the normal server logger rotates by
// hour. All filesystem operations, including startup and rotation, are async.
function createKillProfileOutput({ directory, fileBytes = 5_000_000, files = 4,
  pendingBytes = 2_000_000, onError = () => {} }) {
  const fs = require("node:fs/promises"), path = require("node:path");
  const file = index => path.join(directory, index ? `kill-profile.${index}.jsonl` : "kill-profile.jsonl");
  let queue = [], bytes = 0, size = 0, pump = null, ready = false, closed = false;
  let dropped = 0, written = 0, failed = false;
  async function unlink(name) {
    try { await fs.unlink(name); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  async function initialize() {
    await fs.mkdir(directory, { recursive: true });
    for (let index = 0; index < files; index++) {
      try {
        const stat = await fs.stat(file(index));
        if (stat.size > fileBytes) await unlink(file(index));
        else if (index === 0) size = stat.size;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    ready = true;
  }
  async function rotate() {
    await unlink(file(files - 1));
    for (let index = files - 2; index >= 0; index--) {
      try { await fs.rename(file(index), file(index + 1)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    size = 0;
  }
  async function drain() {
    let entry = null;
    try {
      if (!ready) await initialize();
      while (queue.length) {
        entry = queue.shift();
        if (size + entry.bytes > fileBytes) await rotate();
        await fs.appendFile(file(0), entry.line, "utf8");
        size += entry.bytes;
        bytes -= entry.bytes;
        written++;
        entry = null;
      }
    } catch (error) {
      failed = true;
      dropped += queue.length + (entry ? 1 : 0);
      queue = []; bytes = 0;
      try { onError(error); } catch (_) { /* diagnostics cannot stop play */ }
    } finally { pump = null; }
  }
  return {
    append(line) {
      if (closed || failed) { dropped++; return false; }
      const length = Buffer.byteLength(line);
      if (length > fileBytes || bytes + length > pendingBytes || queue.length >= 4096) {
        dropped++; return false;
      }
      queue.push({ line, bytes: length }); bytes += length;
      if (!pump) pump = drain();
      return true;
    },
    async flush() { if (pump) await pump; },
    async close() { closed = true; if (pump) await pump; },
    status: () => ({ written, dropped, failed, pendingBytes: bytes, fileBytes, files }),
  };
}

module.exports = { createKillProfileOutput };
