"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createChatSocketAuthorityBridge } = require("../src/edge/chat/chatSocketAuthorityBridge");
const { CHAT_EDGE_COMMAND: EDGE, CHAT_OWNER_COMMAND: OWNER } = require("../src/edge/chat/chatSocketProtocol");
const turn = () => new Promise(resolve => setImmediate(resolve));
// EveJS 0.12.8's bridge pumps its queue from a setImmediate of its own, and an
// acknowledgement schedules the next pump the same way, so observing the write
// that follows an ack takes two turns: one for the pump, one for the observer.
const settle = async () => { await turn(); await turn(); };

function fixture() {
  let socket;
  const calls = [], pending = [], errors = [];
  const bridge = createChatSocketAuthorityBridge({
    handleSocket(value) { socket = value; socket.on("error", error => errors.push(error)); },
    sendCommand(command, payload) {
      if (pending.length >= 256) return Promise.reject(new Error("Authority queue is full (256)"));
      calls.push({ command, payload });
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
  });
  bridge.handleRequest(OWNER.OPEN, { socketID: 1 }, { generation: 1 });
  return { bridge, socket, calls, pending, errors,
    complete: () => pending.shift().resolve({ accepted: true }) };
}

test("a chat write burst survives delayed IPC acknowledgements without filling the authority queue", async () => {
  const f = fixture();
  const messages = Array.from({ length: 300 }, (_, i) => `<message>${i}</message>`);
  for (const message of messages) f.socket.write(message);
  await turn();
  assert.equal(f.socket.destroyed, false, "a write burst must not tear down chat");
  assert.equal(f.pending.length, 1, "one socket has at most one outstanding write RPC");
  // Since 0.12.8 the bridge sends one queued stanza per IPC write rather than
  // coalescing the burst; what must hold is that the burst drains in order,
  // one acknowledgement at a time, without ever stacking up on the lane.
  let mostOutstanding = 0;
  while (f.pending.length > 0) {
    mostOutstanding = Math.max(mostOutstanding, f.pending.length);
    f.complete(); await settle();
  }
  assert.equal(mostOutstanding, 1);
  assert.equal(f.calls.map(c => c.payload.data.toString()).join(""), messages.join(""));
  assert.equal(f.socket.writableLength, 0);
  assert.deepEqual(f.errors, []);
});

test("writes queued during a delayed acknowledgement precede the stream end", async () => {
  const f = fixture();
  f.socket.write("first"); await turn();
  f.socket.write("second"); f.socket.end("last");
  await settle(); assert.equal(f.calls.length, 1);
  f.complete(); await settle();
  assert.equal(f.calls[1].payload.data.toString(), "second");
  f.complete(); await settle();
  // The graceful end is ordered behind every prior write and carries its own
  // trailing bytes itself.
  assert.equal(f.calls[2].command, EDGE.END);
  assert.equal(f.calls[2].payload.data.toString(), "last");
  f.complete(); await settle();
  assert.equal(f.socket.destroyed, true);
});

test("a generation change discards old buffered writes", async () => {
  const f = fixture();
  f.socket.write("in-flight"); await turn();
  f.socket.write("queued");
  f.bridge.cleanupGeneration(1);
  f.complete(); await turn();
  assert.equal(f.calls.length, 1);
  assert.equal(f.socket.writableLength, 0);
});

test("a failed write closes the bridge without replaying possibly delivered bytes", async () => {
  const f = fixture();
  f.socket.write("in-flight"); await turn();
  f.socket.write("queued");
  f.pending.shift().reject(new Error("edge disconnected")); await turn();
  assert.equal(f.socket.destroyed, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.errors.length, 1);
});

test("buffered output reports backpressure and drains after acknowledgement", async () => {
  const f = fixture();
  let drains = 0;
  f.socket.on("drain", () => drains++);
  assert.equal(f.socket.write(Buffer.alloc(64 * 1024)), false);
  assert.equal(f.socket.writableLength, 64 * 1024);
  await turn(); f.complete(); await turn();
  assert.equal(drains, 1);
  assert.equal(f.socket.writableLength, 0);
});

test("closing a generation between scheduling and sending cannot write to its replacement", async () => {
  const f = fixture();
  f.socket.write("old bytes");
  queueMicrotask(() => f.bridge.cleanupGeneration(1));
  await turn();
  assert.equal(f.calls.length, 0);
});

test("destroy discards unsent output while preserving the edge destroy command", async () => {
  const f = fixture();
  f.socket.write("in-flight"); await turn();
  f.socket.write("discard"); f.socket.destroy(); await turn();
  assert.deepEqual(f.calls.map(c => c.command), [EDGE.WRITE, EDGE.DESTROY]);
  f.complete(); f.complete(); await turn();
  assert.equal(f.socket.destroyed, true);
  assert.equal(f.socket.writableLength, 0);
});
