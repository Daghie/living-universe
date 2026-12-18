"use strict";
// Streaming sha256 of a file in fixed chunks. fs.readFileSync throws above 2 GiB
// (ERR_FS_FILE_TOO_LARGE), and the world store is ~3.4 GB, so every whole-file hash
// of a file that may be a data store goes through here. Same sync contract as before.

const crypto = require("node:crypto");
const fs = require("node:fs");

const CHUNK_BYTES = 8 * 1024 * 1024;

function sha256FileStream(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

module.exports = { sha256FileStream, CHUNK_BYTES };
