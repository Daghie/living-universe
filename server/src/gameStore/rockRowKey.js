"use strict";
// "rock-row", not "entities": the 32-rock split of an untyped store already writes systems<US>ID<US>entities<US>BUCKET.
const SEP = "\u001f", ROCK = /^systems\u001f([1-9]\d*)\u001frock-row\u001f([1-9]\d*)$/;
const rockRowKey = (systemRowKey, rockID) => `${systemRowKey}${SEP}rock-row${SEP}${rockID}`;
function parseRockRowKey(table, key) {
  const m = table === "miningRuntimeState" ? ROCK.exec(String(key)) : null;
  return m ? { systemRowKey: `systems${SEP}${m[1]}`, rockID: m[2] } : null;
}
module.exports = { rockRowKey, parseRockRowKey };
