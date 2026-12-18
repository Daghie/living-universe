"use strict";

// Mission builder v1 (#565): a small bounded set of "pilot:agent" keys, oldest dropped first. The generators use it
// to know which accepted missions are theirs when a lifecycle event arrives (the stock record is already gone when
// 'quit' arrives), so each can count its own quits. In memory, per process; a restart forgets (counters are
// per process too).

function createHeldSet({ max = 10000 } = {}) {
  const keys = new Set();
  return {
    add(key) {
      keys.delete(key);
      keys.add(key);
      while (keys.size > max) keys.delete(keys.values().next().value);
    },
    delete: (key) => keys.delete(key),
    has: (key) => keys.has(key),
    size: () => keys.size,
  };
}

module.exports = { createHeldSet };
