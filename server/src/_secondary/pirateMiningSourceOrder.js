"use strict";

// One origin in one synchronous dispatch owns these cursors. An unexamined
// system supplies only a lower bound on distance, never an ore offer.
function createMiningSourceOrder(d) {
  const sources = new Map();
  function candidate(choice) {
    const typeID = choice.ore.typeID;
    if (!sources.has(typeID)) sources.set(typeID, {
      selected: choice.selected.filter(id => d.path(id)).sort((a, b) =>
        d.path(a).length - d.path(b).length || a - b),
      cursor: 0, ordinary: [], backup: [],
    });
    return { ...choice, source: sources.get(typeID) };
  }
  function read(choice) {
    const source = choice.source, id = source.selected[source.cursor++];
    const found = d.source(id, choice.ore.typeID);
    if (found?.ordinary) source.ordinary.push(id);
    if (found?.homeBackup && source.backup.length < 8) source.backup.push(id);
  }
  const jumps = choice => {
    const source = choice.source;
    const id = source.ordinary[0] ?? source.selected[source.cursor];
    return id === undefined ? Infinity : d.path(id).length - 1;
  };
  const compare = (a, b) => jumps(a) - jumps(b) || a.cost - b.cost || a.ore.typeID - b.ore.typeID;
  return function rank(choices, limit) {
    const pending = choices.map(candidate), ordinary = [];
    let left = limit;
    while (left > 0 && pending.length) {
      pending.sort(compare);
      const choice = pending.shift(), source = choice.source;
      if (!source.ordinary.length) {
        if (source.cursor >= source.selected.length) continue;
        read(choice);
        // Re-rank when depletion moves the first possible real system further
        // away. A resolved first source competes by its exact distance and cost.
        pending.push(choice);
        continue;
      }
      while (source.ordinary.length < left && source.cursor < source.selected.length) read(choice);
      const selected = source.ordinary.slice(0, left);
      ordinary.push({ ...choice, selected }); left -= selected.length;
    }
    // Backups matter only if this origin has no ordinary offer. In that case
    // every pending source was exhausted, so these are the same first eight
    // backups per ore that an eager survey would find.
    const backup = ordinary.length ? [] : choices.map(candidate)
      .filter(choice => choice.source.backup.length)
      .map(choice => ({ ...choice, selected: choice.source.backup,
        jumps: d.path(choice.source.backup[0]).length - 1 }))
      .sort((a, b) => a.jumps - b.jumps || a.cost - b.cost || a.ore.typeID - b.ore.typeID);
    return { ordinary, backup };
  };
}

module.exports = { createMiningSourceOrder };
