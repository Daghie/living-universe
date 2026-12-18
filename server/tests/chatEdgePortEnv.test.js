"use strict";

// b28 #515: stock 261115.2 removed the xmppServerPort key and the chat edge runtime always handed its worker
// port 5222, so nothing could move the listener (two servers on one machine clashed). EVEJS_XMPP_SERVER_PORT
// reaches the worker again; an explicit port option still wins; no setting keeps 5222.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createChatEdgeRuntime } = require("../src/edge/chat/chatEdgeRuntime");

function workerPortFor(t, { envValue, options = {} }) {
  const previous = process.env.EVEJS_XMPP_SERVER_PORT;
  if (envValue === undefined) delete process.env.EVEJS_XMPP_SERVER_PORT;
  else process.env.EVEJS_XMPP_SERVER_PORT = envValue;
  t.after(() => {
    if (previous === undefined) delete process.env.EVEJS_XMPP_SERVER_PORT;
    else process.env.EVEJS_XMPP_SERVER_PORT = previous;
  });
  let captured = null;
  createChatEdgeRuntime({
    handleSocket: () => {},
    createEdgeClient: (clientOptions) => {
      captured = clientOptions;
      return { call: async () => ({}), start: async () => ({}), shutdown: async () => {} };
    },
    ...options,
  });
  return captured.env.EVEJS_CHAT_EDGE_PORT;
}

test("EVEJS_XMPP_SERVER_PORT reaches the chat edge worker", (t) => {
  assert.equal(workerPortFor(t, { envValue: "25222" }), "25222");
});

test("no setting keeps the stock port 5222", (t) => {
  assert.equal(workerPortFor(t, { envValue: undefined }), "5222");
});

test("an explicit port option wins over the environment", (t) => {
  assert.equal(workerPortFor(t, { envValue: "25222", options: { port: 26222 } }), "26222");
});

// b29 first pass: docs/RUNNING.md says a value that is not a port number is ignored. 0 used to pass (an ephemeral listener).
for (const bad of ["0", "abc", "-5", "70000", "25222.5", " "]) {
  test(`EVEJS_XMPP_SERVER_PORT=${JSON.stringify(bad)} is ignored: the worker keeps 5222`, (t) => {
    assert.equal(workerPortFor(t, { envValue: bad }), "5222");
  });
}
