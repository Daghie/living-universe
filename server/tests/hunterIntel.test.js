"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHunterIntel, SENSOR } = require("../src/space/npc/hunterIntel");

function fixture(player = true) {
  const observer = { itemID: 1, kind: "ship", corporationID: 10, systemID: 31_000_005,
    position: { x: 0, y: 0, z: 0 } };
  const target = { itemID: 2, kind: "ship", typeID: 99, corporationID: 20,
    position: { x: 2e11, y: 0, z: 0 }, signatureRadius: 100,
    ...(player ? { session: { characterID: 123 } } : { pilotCharacterID: 123, npcEntityType: "npc" }) };
  const scene = { systemID: observer.systemID, staticEntities: [],
    dynamicEntities: new Map([[1, observer], [2, target]]) };
  const controller = {};
  const intel = createHunterIntel({ canSense: (a, b) => a.scope === b.scope,
    canHunt: (a, b) => a.corporationID !== b.corporationID });
  const update = now => intel.update(scene, observer, controller, now);
  const destination = now => intel.destination(scene, observer, controller, now);
  update(0);
  return { scene, observer, target, controller, intel, update, destination };
}

for (const player of [true, false]) {
  const kind = player ? "player" : "NPC";
  test(`${kind}: local presence cannot disclose type or a warp point`, () => {
    const f = fixture(player);
    f.target.position.x = SENSOR.scanRangeMeters + 1;
    f.update(10_000);
    assert.equal(f.controller.hunterReports[0].source, "local");
    assert.equal(f.controller.hunterReports[0].typeID, undefined);
    assert.equal(f.controller.hunterReports[0].location, null);
    assert.equal(f.destination(10_000), null);
  });

  test(`${kind}: private interception needs a completed stationary probe`, () => {
    const f = fixture(player);
    assert.equal(f.controller.hunterReports.length, 0);
    f.update(9_999);
    assert.equal(f.controller.hunterReports.length, 0);
    f.update(10_000);
    assert.equal(f.intel.latest(f.controller, 10_000).source, "scan");
    assert.equal(f.destination(10_000), null);
    f.update(39_999);
    assert.equal(f.destination(39_999), null);
    f.update(40_000);
    const fix = f.destination(40_000);
    assert.equal(fix.report.source, "probe");
    assert.deepEqual(fix.position, f.target.position);
    f.target.position.x += 20_000;
    assert.equal(f.destination(40_001), null);
    assert.notDeepEqual(fix.position, f.target.position, "a fix is a snapshot");
  });

  test(`${kind}: cloak, warp, invulnerability, scope and range prevent sensing`, () => {
    for (const mutation of [t => t.isCloaked = true, t => t.cloakMode = 1,
      // EveJS 261028: a warp is a Ball in mode WARP, its destination on warpDestination.
      t => { t.mode = "WARP"; t.effectStamp = 5; t.warpDestination = { targetPoint: { x: 123, y: 0, z: 0 } }; },
      t => t.invulnerable = true, t => t.scope = "private-instance",
      t => t.position.x = SENSOR.scanRangeMeters + 1]) {
      const f = fixture(player);
      mutation(f.target);
      f.update(10_000);
      f.update(40_000);
      assert.equal(f.intel.latest(f.controller, 40_000), null);
      assert.equal(f.destination(40_000), null);
    }
  });

  test(`${kind}: a cloak or warp between samples cancels probing`, () => {
    const f = fixture(player);
    f.update(10_000);
    f.target.hunterContactRevision = 1;
    f.update(40_000);
    assert.equal(f.destination(40_000), null);
    f.update(70_000);
    assert.equal(f.destination(70_000).report.source, "probe");
    f.target.hunterContactRevision = 2;
    assert.equal(f.destination(70_001), null);
  });

  test(`${kind}: sightings ignore alignment and hidden warp destinations`, () => {
    const f = fixture(player);
    f.target.position.x = 100_000;
    Object.defineProperty(f.target, "targetPoint", { get() { throw Error("hidden alignment"); } });
    const sight = f.intel.sight(f.scene, f.observer, f.controller, f.target, 1);
    assert.deepEqual(sight.location.position, f.target.position);
    assert.equal(f.destination(1), null, "a private position still needs probes to warp");
    f.target.mode = "WARP";
    f.target.effectStamp = 5;
    f.target.warpDestination = { get targetPoint() { throw Error("hidden destination"); } };
    assert.equal(f.intel.sight(f.scene, f.observer, f.controller, f.target, 3000), null);
  });
}

test("scans narrow public destinations; probing follows investigation", () => {
  const f = fixture();
  f.scene.staticEntities.push({ itemID: 90, kind: "station", position: { x: 2.1e11, y: 0, z: 0 } });
  f.scene.staticEntities.push({ itemID: 91, kind: "station", position: { x: -2.1e11, y: 0, z: 0 } });
  f.update(10_000);
  const r = f.intel.latest(f.controller, 10_000);
  assert.deepEqual(r.location.candidates.map(p => p.id), [90]);
  assert.equal(r.location.position, undefined);
  assert.deepEqual(f.destination(10_000).position, f.scene.staticEntities[0].position);
  f.observer.position = { x: 2.1e11, y: 0, z: 0 };
  assert.equal(f.destination(20_000), null, "arrival completes the public investigation");
  f.update(20_000);
  assert.equal(f.destination(20_000), null);
  f.update(50_000);
  assert.equal(f.destination(50_000).report.source, "probe");
});

test("reports expire without being refreshed by recipients", () => {
  const f = fixture();
  f.update(10_000);
  f.update(40_000);
  assert.equal(f.destination(50_000), null);
  assert.equal(f.intel.latest(f.controller, 100_000), null);
});

test("corporation and alliance members receive independent dated copies", () => {
  const f = fixture();
  f.observer.allianceID = 5;
  const peers = [
    { corporationID: 10 }, { corporationID: 11, allianceID: 5 }, { corporationID: 12 },
  ].map((props, index) => {
    const entity = { ...f.observer, allianceID: 0, ...props, itemID: 10 + index };
    const controller = {};
    f.scene.dynamicEntities.set(entity.itemID, entity);
    f.intel.register(f.scene, entity, controller, 0);
    return { entity, controller };
  });
  f.target.position.x = 100_000;
  f.intel.sight(f.scene, f.observer, f.controller, f.target, 1);
  assert.equal(peers[0].controller.hunterReports[0].observedAtMs, 1);
  assert.equal(peers[1].controller.hunterReports[0].observerID, 1);
  assert.equal(peers[2].controller.hunterReports.length, 0);
  f.target.position.x = 150_000;
  assert.equal(peers[0].controller.hunterReports[0].location.position.x, 100_000);
  peers[0].controller.hunterReports[0].location.position.x = 1;
  assert.equal(peers[1].controller.hunterReports[0].location.position.x, 100_000);
});

test("only present, visible witnesses learn a gate exit; arrival creates no history", () => {
  const f = fixture();
  const gate = { itemID: 90, kind: "stargate", destinationSolarSystemID: 31_000_006,
    position: { x: 100_000, y: 0, z: 0 } };
  f.target.position = { ...gate.position };
  f.intel.witnessGate(f.scene, f.target, gate, 1);
  assert.equal(f.intel.latest(f.controller, 1).location.exitSystemID, 31_000_006);
  const newcomer = { ...f.observer, itemID: 3 };
  const controller = {};
  f.scene.dynamicEntities.set(3, newcomer);
  f.intel.register(f.scene, newcomer, controller, 2);
  assert.equal(f.intel.latest(controller, 2), null);
  f.target.position.x = 1e12;
  gate.destinationSolarSystemID = 31_000_007;
  f.intel.witnessGate(f.scene, f.target, gate, 3);
  assert.equal(f.intel.latest(f.controller, 3).location.exitSystemID, 31_000_006);
});

test("per-scene scan work and retained reports stay bounded", () => {
  const f = fixture();
  for (let id = 3; id < 300; id++) f.scene.dynamicEntities.set(id, { ...f.target, itemID: id });
  f.update(10_000);
  assert.equal(f.intel.metrics(f.scene).samples, SENSOR.maxSamplesPerTick);
  const other = { ...f.observer, itemID: 999 };
  const controller = {};
  f.scene.dynamicEntities.set(999, other);
  f.intel.update(f.scene, other, controller, 0);
  f.intel.update(f.scene, other, controller, 10_000);
  assert.equal(f.intel.metrics(f.scene).samples, SENSOR.maxSamplesPerTick);
  for (let now = 10_001; now < 10_010; now++) f.update(now);
  assert.ok(f.controller.hunterReports.length <= SENSOR.maxReports);
});

// A busy system writes one presence report per sensed ship. Those reports must
// not push a real sighting out of the 32 slots (Sendaya: 32 x local, no hunt).
function capFixture() {
  const observer = { itemID: 1, kind: "ship", corporationID: 10, systemID: 31_000_005,
    position: { x: 0, y: 0, z: 0 } };
  const scene = { systemID: observer.systemID, staticEntities: [],
    dynamicEntities: new Map([[1, observer]]) };
  const controller = {};
  const intel = createHunterIntel({ canHunt: (a, b) => b.prey === true });
  intel.register(scene, observer, controller, 0);
  const ship = (itemID, x = 1e9, prey = false) => {
    const entity = { itemID, kind: "ship", typeID: 99, corporationID: 20, prey,
      position: { x, y: 0, z: 0 }, signatureRadius: 100 };
    scene.dynamicEntities.set(itemID, entity);
    return entity;
  };
  const send = (source, targetID, now) => intel.deliver(scene, observer, controller, {
    source, targetID, observerID: 1, observerCorporationID: 10, observedAtMs: now,
    expiresAtMs: now + SENSOR.reportLifetimeMs, location: null }, now);
  const held = (source) => controller.hunterReports.filter(r => r.source === source).map(r => r.targetID);
  return { scene, observer, controller, intel, ship, send, held };
}
const ids = (from, count) => Array.from({ length: count }, (_, i) => from + i);

test("row 1: 40 local reports after a sighting never evict that sighting", () => {
  const f = capFixture();
  const player = f.ship(2, 35_000, true);
  const sighting = f.intel.sight(f.scene, f.observer, f.controller, player, 1);
  assert.equal(sighting.source, "sighting");
  for (const id of ids(100, 40)) f.send("local", id, 2);
  assert.ok(f.controller.hunterReports.length <= SENSOR.maxReports);
  assert.deepEqual(f.held("sighting"), [2]);
  assert.ok(f.intel.fresh(f.controller, 2).some(r => r.source === "sighting" && r.targetID === 2));
  assert.equal(f.intel.latest(f.controller, 2).targetID, 2);
  assert.equal(f.intel.latest(f.controller, 2).source, "sighting");
});

test("row 1: a sighting written mid-scan survives 40 later ships in the same scan", () => {
  const f = capFixture();
  f.ship(2, 35_000, true);
  for (const id of ids(100, 40)) f.ship(id);
  f.intel.update(f.scene, f.observer, f.controller, 10_000);
  assert.equal(f.intel.metrics(f.scene).samples, 42, "one full scan pass ran in this tick");
  assert.ok(f.controller.hunterReports.length <= SENSOR.maxReports);
  assert.deepEqual(f.held("sighting"), [2]);
  assert.equal(f.intel.latest(f.controller, 10_000).targetID, 2);
});

test("over the cap the oldest local goes first; non-local only when no local is left", () => {
  const mixed = capFixture();
  for (const id of ids(200, 31)) mixed.send("scan", id, 1);
  for (const id of ids(100, 10)) mixed.send("local", id, 2);
  assert.equal(mixed.controller.hunterReports.length, SENSOR.maxReports);
  assert.deepEqual(mixed.held("scan"), ids(200, 31), "all 31 non-local kept");
  assert.deepEqual(mixed.held("local"), [109], "only the newest local fits");

  const middle = capFixture();
  for (const id of ids(100, 5)) middle.send("local", id, 1);
  middle.send("sighting", 2, 2);
  for (const id of ids(110, 27)) middle.send("local", id, 3);
  assert.equal(middle.controller.hunterReports.length, SENSOR.maxReports);
  assert.deepEqual(middle.held("sighting"), [2]);
  assert.deepEqual(middle.held("local"), [...ids(101, 4), ...ids(110, 27)],
    "the oldest local report leaves first, in write order");

  const full = capFixture();
  for (const id of ids(200, 32)) full.send("scan", id, 1);
  full.send("local", 100, 2);
  assert.deepEqual(full.held("scan"), ids(200, 32), "a local never displaces a non-local");
  assert.deepEqual(full.held("local"), []);

  const noLocal = capFixture();
  for (const id of ids(200, 33)) noLocal.send("scan", id, 1);
  assert.deepEqual(noLocal.held("scan"), ids(201, 32), "with no local left the oldest non-local goes");
});

test("control: a local-only list keeps the newest 32 and local never replaces non-local", () => {
  const f = capFixture();
  for (const id of ids(100, 40)) f.send("local", id, 1);
  assert.deepEqual(f.held("local"), ids(108, 32));

  const same = capFixture();
  same.send("sighting", 2, 1);
  same.send("local", 2, 2);
  assert.deepEqual(same.controller.hunterReports.map(r => [r.targetID, r.source]), [[2, "sighting"]]);
});

test("tier rule: 40 huntable ships beyond 150 km never evict the player's confirmed sighting", () => {
  const f = capFixture();
  f.ship(2, 35_000, true);
  for (const id of ids(100, 40)) f.ship(id, 1e9, true);
  f.intel.update(f.scene, f.observer, f.controller, 10_000);
  assert.equal(f.intel.metrics(f.scene).samples, 42, "one full scan pass ran in this tick");
  assert.ok(f.controller.hunterReports.length <= SENSOR.maxReports);
  assert.deepEqual(f.held("sighting"), [2]);
  assert.deepEqual(f.held("scan"), ids(109, 31), "the newest scan leads fill what is left");
  assert.equal(f.intel.latest(f.controller, 10_000).targetID, 2);
});

test("tier rule: scan goes before confirmed; 33 confirmed and nothing lower drops the oldest", () => {
  const sources = ["sighting", "probe", "gate"];
  const mixed = capFixture();
  mixed.send("scan", 100, 1);
  for (const id of ids(200, 32)) mixed.send(sources[id % 3], id, 2);
  assert.deepEqual(mixed.held("scan"), [], "the scan lead leaves though it is not the only old report");
  assert.deepEqual(mixed.controller.hunterReports.map(r => r.targetID), ids(200, 32));

  const order = capFixture();
  order.send("sighting", 2, 1);
  order.send("scan", 100, 2);
  order.send("local", 101, 3);
  for (const id of ids(200, 30)) order.send("gate", id, 4);
  assert.deepEqual(order.held("local"), [], "the lowest tier goes first");
  assert.deepEqual(order.held("scan"), [100]);
  assert.deepEqual(order.held("sighting"), [2]);
  order.send("gate", 300, 5);
  assert.deepEqual(order.held("scan"), [], "then the next tier");
  assert.deepEqual(order.held("sighting"), [2]);

  const full = capFixture();
  for (const id of ids(200, 33)) full.send(sources[id % 3], id, 1);
  assert.deepEqual(full.controller.hunterReports.map(r => r.targetID), ids(201, 32),
    "with nothing lower the oldest confirmed goes and the cap holds");
});

// Row 5a, deterministic: known ships, known observers, 1 s tick. Bound = deadline +
// (observers ahead in the scan queue x tick) + 2 s.
for (const [ships, observers] of [[40, 3], [80, 2]]) {
  test(`row 5a: ${ships} ships, ${observers} observers: every scan ends within its bound`, () => {
    const TICK = 1000;
    const f = capFixture();
    const hunters = [{ entity: f.observer, controller: f.controller }];
    for (let index = 1; index < observers; index += 1) {
      const entity = { ...f.observer, itemID: 1 + index };
      const controller = {};
      f.scene.dynamicEntities.set(entity.itemID, entity);
      f.intel.register(f.scene, entity, controller, 0);
      hunters.push({ entity, controller });
    }
    for (const id of ids(100, ships)) f.ship(id);
    const lastShip = 100 + ships - 1;
    const ended = hunters.map(() => []);
    for (let now = 10_000; now <= 50_000; now += TICK) {
      for (const h of hunters) f.intel.update(f.scene, h.entity, h.controller, now);
      hunters.forEach((h, index) => {
        if (h.controller.hunterReports.some(r => r.targetID === lastShip && r.observedAtMs === now)) ended[index].push(now);
      });
    }
    ended.forEach((scans, ahead) => {
      const bound = ahead * TICK + 2000;
      assert.ok(scans.length >= 3, `observer ${ahead} keeps scanning: ${scans}`);
      assert.ok(scans[0] <= 10_000 + bound, `observer ${ahead} first scan: ${scans}`);
      for (let i = 1; i < scans.length; i += 1) {
        assert.ok(scans[i] - scans[i - 1] <= SENSOR.scanIntervalMs + bound, `observer ${ahead}: ${scans}`);
      }
    });
  });
}

test("disabled sensors, disabled probes and small signatures limit private fixes", () => {
  for (const change of [f => f.observer.hunterSensorsDisabled = true,
    f => f.observer.hunterProbingDisabled = true,
    f => f.observer.scanResolution = 0, f => f.target.signatureRadius = 25]) {
    const f = fixture();
    change(f);
    f.update(10_000);
    f.update(40_000);
    assert.equal(f.destination(40_000), null);
  }
});

test("timed invulnerability ends at its deadline for both prey classes", () => {
  for (const player of [true, false]) {
    const f = fixture(player);
    f.target.timedInvulnerabilityActive = true;
    f.target.timedInvulnerabilityUntilMs = 20_000;
    f.update(10_000);
    assert.equal(f.intel.latest(f.controller, 10_000), null);
    f.update(20_000);
    assert.equal(f.intel.latest(f.controller, 20_000).source, "scan");
  }
});

test("a blocked search warp does not count as an investigation", () => {
  const f = fixture();
  f.scene.staticEntities.push({ itemID: 90, kind: "station", position: { x: 2.1e11, y: 0, z: 0 } });
  f.update(10_000);
  const planned = f.destination(10_000);
  f.update(20_000);
  f.update(50_000);
  assert.equal(f.destination(50_000).report.source, "scan");
  assert.deepEqual(f.destination(50_000).position, planned.position);
});

test("unfinished scans rotate rather than starving later hunters", () => {
  const f = fixture();
  for (let id = 3; id < 300; id++) f.scene.dynamicEntities.set(id, { ...f.target, itemID: id });
  const second = { ...f.observer, itemID: 500, corporationID: 50 };
  f.scene.dynamicEntities.set(500, second);
  const controller = {};
  f.intel.update(f.scene, second, controller, 0);
  for (let now = 10_000; now < 10_005; now++) {
    f.update(now);
    f.intel.update(f.scene, second, controller, now);
  }
  assert.ok(controller.hunterReports.some(r => r.source === "scan" && r.observerID === 500));
});

test("staggered behavior thinks still service every queued observer", () => {
  const f = fixture();
  for (let id = 3; id < 300; id++) f.scene.dynamicEntities.set(id, { ...f.target, itemID: id });
  const hunters = [1, 2, 3].map(id => {
    const entity = { ...f.observer, itemID: 500 + id, corporationID: 50 + id };
    const controller = {};
    f.scene.dynamicEntities.set(entity.itemID, entity);
    f.intel.update(f.scene, entity, controller, 0);
    return { entity, controller };
  });
  for (let tick = 0; tick < 15; tick++) {
    const h = hunters[tick % hunters.length];
    f.intel.update(f.scene, h.entity, h.controller, 10_000 + tick * 100);
  }
  for (const h of hunters) assert.ok(h.controller.hunterReports.some(r => r.source === "scan" && r.observerID === h.entity.itemID));
});
