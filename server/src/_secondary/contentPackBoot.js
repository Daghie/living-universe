"use strict";

// Two savings at server start; neither changes what a pack contains.
// 1. Stock checks every pack a second time while it merges them (about 19 s for the shipped packs). The
//    first check is receipted in validated.json under the file's hash and the hash of the checking code.
// 2. Stock keeps every parsed pack for the life of the process. The merged authority holds its own copy.

function receiptOf(loaded) {
  const receipt = loaded?.validation;
  const manifest = loaded?.pack?.manifest;
  return typeof loaded?.filePath === "string" && loaded.bytes > 0 && receipt?.packSha256 && manifest &&
    receipt.id === manifest.id && receipt.version === manifest.version ? receipt : null;
}

// After the merge only the dungeon part goes; a later merge reads it from the file again.
function release(loadedPacks) {
  const manager = require("../contentPacks/contentPackManager");
  for (const loaded of loadedPacks || []) {
    const payload = loaded?.pack?.payload;
    if (typeof loaded?.filePath !== "string" || !payload?.dungeon || Object.isFrozen(payload) ||
        Object.getOwnPropertyDescriptor(payload, "dungeon")?.get) continue;
    let read = null; // kept only while someone still uses it
    Object.defineProperty(payload, "dungeon", {
      configurable: true, enumerable: true,
      get() {
        let dungeon = read?.deref();
        if (!dungeon) {
          dungeon = manager.readContentPackFile(loaded.filePath, { readOnly: true }).pack.payload.dungeon;
          read = new WeakRef(dungeon);
        }
        return dungeon;
      },
    });
  }
}

module.exports = { receiptOf, release };
