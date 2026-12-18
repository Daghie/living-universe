"use strict";

require("./helpers/testEnv")();

// The attributes a live skillTrainingSpeed change pushes to an online client,
// built by the REAL payload code (nothing stubbed): the five learning
// attributes 164-168, scaled, with the value the client held as the old value.
//
// What this proves: the payload. What it does not: that the retail client's
// skill catalogue refreshes from it (UNVERIFIED; no client is run).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "../src");
const config = require(path.join(src, "config"));
const characterState = require(path.join(src, "services/character/characterState"));
const registry = require(path.join(src, "services/chat/sessionRegistry"));
const notifications = require(path.join(src, "services/skills/training/skillQueueNotifications"));
const {
  buildImplantAttributeChangePayloads,
} = require(path.join(src, "services/dogma/implants/activeImplantModifiers"));

const CHARACTER_ID = 9101;
const LEARNING = [164, 165, 166, 167, 168];
const BASE = { 164: 20, 165: 21, 166: 22, 167: 23, 168: 24 };

const record = {
  characterID: CHARACTER_ID,
  typeID: 1373,
  characterAttributes: { charisma: 20, intelligence: 21, memory: 22, perception: 23, willpower: 24 },
};
const realGetCharacterRecord = characterState.getCharacterRecord;
const realSpeed = config.skillTrainingSpeed;

function withSpeed(speed, fn) {
  characterState.getCharacterRecord = () => record;
  config.skillTrainingSpeed = speed;
  try {
    return fn();
  } finally {
    config.skillTrainingSpeed = realSpeed;
    characterState.getCharacterRecord = realGetCharacterRecord;
  }
}

function onlineSession() {
  const sent = [];
  const session = {
    characterID: CHARACTER_ID,
    userid: 91,
    socket: { destroyed: false },
    sendNotification: (...args) => sent.push(args),
  };
  registry.register(session);
  return { sent, session };
}

// [attributeID, new, old] of every learning-attribute change in what was sent.
function learningChanges(sent, kind) {
  const out = [];
  for (const [name, , payload] of sent) {
    assert.equal(name, kind);
    const items = kind === "OnMultiEvent"
      ? payload[0].items.map((pair) => pair.items[0].items)
      : payload[0].items;
    for (const change of items) {
      assert.equal(change[0], "OnModuleAttributeChange");
      if (LEARNING.includes(change[3])) out.push([change[3], change[5], change[6]]);
    }
  }
  return out;
}

const scaled = (factor) => LEARNING.map((id) => [id, BASE[id] * factor]);

test("1x -> 10x: new value is scaled, old value is the 1x value the client held", () => {
  withSpeed(10, () => {
    const changes = buildImplantAttributeChangePayloads({ characterID: CHARACTER_ID }, CHARACTER_ID, { previousMultiplier: 1 });
    assert.deepEqual(
      changes.filter((c) => LEARNING.includes(c[3])).map((c) => [c[3], c[5], c[6]]),
      LEARNING.map((id) => [id, BASE[id] * 10, BASE[id]]),
    );
  });
});

test("10x -> 1x: new value is the plain attribute, old value is the 10x value", () => {
  withSpeed(1, () => {
    const changes = buildImplantAttributeChangePayloads({ characterID: CHARACTER_ID }, CHARACTER_ID, { previousMultiplier: 10 });
    assert.deepEqual(
      changes.map((c) => [c[3], c[5], c[6]]),
      LEARNING.map((id) => [id, BASE[id], BASE[id] * 10]),
    );
  });
});

test("no previous multiplier: old value stays null, new value unchanged (every other caller)", () => {
  for (const speed of [1, 10]) {
    withSpeed(speed, () => {
      const changes = buildImplantAttributeChangePayloads({ characterID: CHARACTER_ID }, CHARACTER_ID);
      assert.deepEqual(changes.map((c) => [c[3], c[5], c[6]]), LEARNING.map((id) => [id, BASE[id] * speed, null]));
      const withEmpty = buildImplantAttributeChangePayloads({ characterID: CHARACTER_ID }, CHARACTER_ID, {});
      const figures = (rows) => rows.map((c) => [c[1], c[2], c[3], c[5], c[6]]);
      assert.deepEqual(figures(withEmpty), figures(changes));
    });
  }
});

test("invalid previous multiplier is ignored, not scaled", () => {
  withSpeed(10, () => {
    for (const bad of [0, -1, NaN, "x", null, undefined]) {
      const changes = buildImplantAttributeChangePayloads({ characterID: CHARACTER_ID }, CHARACTER_ID, { previousMultiplier: bad });
      assert.deepEqual(changes.map((c) => c[6]), LEARNING.map(() => null), String(bad));
    }
  });
});

test("real OnMultiEvent notice carries the true old values at 1x -> 10x and 10x -> 1x", () => {
  for (const [from, to] of [[1, 10], [10, 1]]) {
    const { sent, session } = onlineSession();
    try {
      withSpeed(to, () => assert.equal(notifications.notifySkillDogmaAttributesChangedAsMultiEvent(CHARACTER_ID, { previousMultiplier: from }), true));
      assert.deepEqual(
        learningChanges(sent, "OnMultiEvent"),
        LEARNING.map((id) => [id, BASE[id] * to, BASE[id] * from]),
      );
    } finally {
      registry.unregister(session);
    }
  }
});

test("mirror notice: OnModuleAttributeChanges as the implant path sends it, at 1x -> 10x and 10x -> 1x", () => {
  for (const [from, to] of [[1, 10], [10, 1]]) {
    const { sent, session } = onlineSession();
    try {
      withSpeed(to, () => assert.equal(notifications.notifySkillTrainingSpeedAttributeChanges(CHARACTER_ID, { previousMultiplier: from }), true));
      assert.equal(sent.length, 1);
      assert.equal(sent[0][1], "clientID");
      assert.deepEqual(
        learningChanges(sent, "OnModuleAttributeChanges"),
        LEARNING.map((id) => [id, BASE[id] * to, BASE[id] * from]),
      );
      // Five learning attributes only, in the implant path's own shape.
      assert.equal(sent[0][2][0].items.length, 5);
      assert.equal(sent[0][2][0].type, "list");
    } finally {
      registry.unregister(session);
    }
  }
});

test("mirror notice reaches online characters only", () => {
  withSpeed(10, () => {
    assert.equal(notifications.notifySkillTrainingSpeedAttributeChanges(CHARACTER_ID, { previousMultiplier: 1 }), false);
  });
});

test("scaled helper values stay x factor (no double scale)", () => {
  withSpeed(10, () => {
    const changes = buildImplantAttributeChangePayloads({ characterID: CHARACTER_ID }, CHARACTER_ID, { previousMultiplier: 1 });
    assert.deepEqual(changes.map((c) => [c[3], c[5]]), scaled(10));
  });
});
