"use strict";
// #403 (TO gate for the 261108.1 port, G-chat): a system chat message over 3,800 characters (the
// /help reply) is split into pieces of at most 3,800 characters or 80 lines, in order, with no
// line lost or reordered; a short message is sent unchanged as one piece.

const test = require("node:test");
const assert = require("node:assert/strict");
const { splitSystemMessage } = require("../src/services/chat/systemMessageChunks");

test("a long system message splits in order, each piece within the limits, nothing lost", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `/command${i} - ${"x".repeat(30)}`);
  const message = lines.join("<br>");
  assert.ok(message.length > 3800);
  const chunks = splitSystemMessage(message);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3800, `piece of ${chunk.length} chars`);
    assert.ok(chunk.split("<br>").length <= 80);
  }
  assert.deepEqual(chunks.join("<br>").split("<br>"), lines, "same lines, same order");
});

test("a short system message is one unchanged piece", () => {
  assert.deepEqual(splitSystemMessage("Unknown command: /x. Use /help."), ["Unknown command: /x. Use /help."]);
  const exact = "y".repeat(3800);
  assert.deepEqual(splitSystemMessage(exact), [exact]);
});
