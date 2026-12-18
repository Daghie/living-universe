"use strict";

// Client 3724492 ignores an empty Local membership list, so a pilot entering a wormhole kept the last system's
// roster and never switched channel. The viewer's own row is in their own delayed-room list; nobody else is told.

require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const chatRuntime = require(path.join(__dirname, "../src/_secondary/chat/chatRuntime"));

const session = (id, systemID) => ({
  characterID: id, charid: id, userid: id, solarsystemid2: systemID, solarsystemid: systemID,
  corpid: 1000009, socket: { destroyed: false }, characterName: `P${id}`,
});

test("entering a wormhole sends the pilot a non-empty list and tells no one else", () => {
  const events = [];
  const names = ["local-membership-list", "local-join", "local-leave"];
  const listeners = names.map((name) => {
    const fn = (event) => events.push({ name, roomName: event.roomName, count: (event.members || []).length });
    chatRuntime.on(name, fn);
    return [name, fn];
  });
  try {
    const me = session(140000771, 30000140);
    chatRuntime.joinLocalLsc(me);
    events.length = 0;
    me.solarsystemid2 = me.solarsystemid = 31000620;
    chatRuntime.moveLocalLsc(me, 30000140);
    const lists = events.filter((e) => e.name === "local-membership-list" && e.roomName === "wormhole_31000620");
    assert.ok(lists.length >= 1);
    assert.ok(lists.every((e) => e.count === 1), "own row only");
    assert.equal(events.filter((e) => e.name === "local-join" && e.roomName === "wormhole_31000620").length, 0);
    chatRuntime.leaveLocalLsc(me);
  } finally {
    for (const [name, fn] of listeners) chatRuntime.off(name, fn);
  }
});

function assertSuppressedLocalListsNobody(characterID, systemID, label) {
  const events = [];
  const names = ["local-membership-list", "local-join", "local-leave"];
  const listeners = names.map((name) => {
    const fn = (event) => events.push({ name, roomName: event.roomName, count: (event.members || []).length });
    chatRuntime.on(name, fn);
    return [name, fn];
  });
  try {
    const me = session(characterID, 30000140);
    chatRuntime.joinLocalLsc(me);
    me.solarsystemid2 = me.solarsystemid = systemID;
    events.length = 0;
    chatRuntime.moveLocalLsc(me, 30000140);
    const roomName = `nolocal_${systemID}`;
    const lists = events.filter((e) => e.name === "local-membership-list" && e.roomName === roomName);
    assert.ok(lists.length >= 1, `${label}: membership snapshot sent`);
    assert.ok(lists.every((e) => e.count === 0), `${label}: nobody listed, not even the pilot`);
    assert.equal(
      events.filter((e) => e.name === "local-join" && e.roomName === roomName).length,
      0,
      `${label}: no local-join`,
    );
    chatRuntime.leaveLocalLsc(me);
  } finally {
    for (const [name, fn] of listeners) chatRuntime.off(name, fn);
  }
}

test("void Local lists nobody, not even the pilot", () => {
  assertSuppressedLocalListsNobody(140000772, 34000001, "void");
});

test("abyssal Local lists nobody, not even the pilot", () => {
  assertSuppressedLocalListsNobody(140000773, 32000001, "abyssal");
});
