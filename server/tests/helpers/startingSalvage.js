"use strict";
const policy = require("../../src/_secondary/factionStartingSalvage");
const owners = require("../../src/space/npc/ambientTraffic/factionProductionOwners");
const types = Object.entries(policy.GROUPS).flatMap(([groupName, count], group) =>
  Array.from({ length: count }, (_, index) => ({ typeID: group * 100 + index + 1,
    name: `Fixture ${groupName} ${index}`, groupName, published: true })));
const factions = [...new Map(owners.EMPLOYERS.map(owner => [owner.factionID, owner])).values()];

function memoryLedger() {
  const cache = new Map(); let disk = new Map(), failWrite = "", failFlush = false, lostReply = false;
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), copy(value)])) : null;
    },
    write: (id, value) => { if (id === failWrite) return false; cache.set(id, copy(value)); return true; },
    remove: id => (cache.delete(id), true),
    flush: () => {
      if (failFlush) throw Error("FIXTURE_FLUSH_FAILED");
      disk = new Map([...cache].map(([id, row]) => [id, copy(row)]));
      if (lostReply) throw Error("FIXTURE_LOST_REPLY");
    }, authorize: () => true,
  };
  const create = () => require("../../src/space/npc/ambientTraffic/livingFactionResources").createFactionResources(options);
  return { pool: create(), cache, restart() { cache.clear(); for (const [id, row] of disk) cache.set(id, copy(row)); return create(); },
    failWrite: id => { failWrite = id; }, failFlush: value => { failFlush = value; }, lostReply: value => { lostReply = value; } };
}
function grantor(pool, count = 2, factionRows = factions) {
  return policy.createFactionStartingSalvage({ resources: pool, listTypes: () => types,
    workplaces: () => factionRows.map((owner, index) => ({ factionID: owner.factionID,
      bases: Array.from({ length: count }, (_, base) => ({ stationID: index * 10 + base + 1,
        stationName: `Fixture ${index}/${base}`, corporationID: owner.corporationID })) })) });
}
module.exports = { policy, types, factions, memoryLedger, grantor };
