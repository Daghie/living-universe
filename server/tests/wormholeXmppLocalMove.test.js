"use strict";

// With the stock client's Local on the XMPP path, Local switches rooms only when the client receives its own presence
// in the new room. A wormhole room lists nobody until they speak, and the move used to skip the join for a pilot who
// had not spoken, so Local kept the last system's room and printed no "Channel changed" line.

require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// chatCommands drags in the whole NPC catalog, which needs reference data a scratch store lacks; Local moves don't use it.
const commandsPath = require.resolve(path.join(__dirname, "../src/services/chat/chatCommands"));
require.cache[commandsPath] = {
  id: commandsPath, filename: commandsPath, loaded: true,
  exports: { executeClientChatCommand() {}, isChatCommandText() { return false; }, DEFAULT_MOTD_MESSAGE: "Local" },
};

const sessionRegistry = require(path.join(__dirname, "../src/services/chat/sessionRegistry"));
const chatRuntime = require(path.join(__dirname, "../src/_secondary/chat/chatRuntime"));
const xmpp = require(path.join(__dirname, "../src/services/chat/xmppStubServer"));
const { buildXmppUserJid } = require(path.join(__dirname, "../src/services/chat/xmppConfig"));

const CHARACTER_ID = 140000774;

function makeSession(systemID) {
  return {
    characterID: CHARACTER_ID, charid: CHARACTER_ID, userid: CHARACTER_ID, userName: String(CHARACTER_ID),
    solarsystemid2: systemID, solarsystemid: systemID, corpid: 1000009, corporationID: 1000009,
    characterName: `P${CHARACTER_ID}`, socket: { destroyed: false },
  };
}

function makeClient(written) {
  return {
    socket: { destroyed: false, write(xml) { written.push(String(xml)); return true; } },
    buffer: "", stage: "ready", userName: String(CHARACTER_ID),
    boundJid: buildXmppUserJid(String(CHARACTER_ID), "eveclient"),
    nick: String(CHARACTER_ID), lastRoomJid: "", localWelcomeSent: true,
    roomBacklogCursorMs: new Map(), rooms: new Set(),
  };
}

function moveTo(systemID, roomName) {
  xmpp.__test__.resetState();
  const written = [];
  const client = makeClient(written);
  xmpp.__test__.registerClient(client);
  const session = makeSession(30000140);
  sessionRegistry.register(session);
  try {
    chatRuntime.joinLocalLsc(session);
    xmpp.moveSessionToCurrentLocalRoom(session);
    written.length = 0;
    const previous = session.solarsystemid2;
    session.solarsystemid2 = session.solarsystemid = systemID;
    chatRuntime.moveLocalLsc(session, previous);
    xmpp.moveSessionToCurrentLocalRoom(session);
    const rooms = [...client.rooms].map((jid) => jid.split("@")[0]);
    const selfPresence = written.filter((xml) => xml.includes(`from='${roomName}@`) && xml.includes("code='110'"));
    const subject = written.filter((xml) => xml.includes(`from='${roomName}@`) && xml.includes("<subject>"));
    chatRuntime.leaveLocalLsc(session);
    return { rooms, selfPresence, subject };
  } finally {
    sessionRegistry.unregister(session);
    xmpp.__test__.resetState();
  }
}

test("a pilot who enters a wormhole is joined to its room and told so", () => {
  const { rooms, selfPresence, subject } = moveTo(31000622, "wormhole_31000622");
  assert.deepEqual(rooms, ["wormhole_31000622"]);
  assert.equal(selfPresence.length, 1, "the client gets its own presence in the new room");
  assert.ok(subject.length >= 1, "a room message reaches the client: it ignores its own presence in a wormhole room");
});

test("a pilot who enters a void system is still left to the client (no XMPP room)", () => {
  const { rooms } = moveTo(34000010, "nolocal_34000010");
  assert.deepEqual(rooms, []);
});

test("a pilot who enters known space is joined as before", () => {
  const { rooms } = moveTo(30000142, "local_30000142");
  assert.deepEqual(rooms, ["local_30000142"]);
});
