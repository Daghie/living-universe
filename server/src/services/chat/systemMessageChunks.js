"use strict";

// The stock client never caps the height of a system-sender chat entry, so one
// multi-KB speak message (e.g. /help) becomes a single huge scroll node and
// tears the chat window. Split long messages into small pieces.
const SYSTEM_MESSAGE_CHUNK_THRESHOLD = 3800;
const SYSTEM_MESSAGE_CHUNK_MAX_LINES = 80;
const SYSTEM_MESSAGE_CHUNK_MAX_CHARS = 3800;

function splitSystemMessage(message) {
  const text = String(message || "");
  if (text.length <= SYSTEM_MESSAGE_CHUNK_THRESHOLD) {
    return [text];
  }
  const lines = text.split(/<br>|\n/);
  const chunks = [];
  let current = [];
  let currentChars = 0;
  for (const line of lines) {
    if (
      current.length > 0 &&
      (current.length >= SYSTEM_MESSAGE_CHUNK_MAX_LINES ||
        currentChars + line.length + "<br>".length > SYSTEM_MESSAGE_CHUNK_MAX_CHARS)
    ) {
      chunks.push(current.join("<br>"));
      current = [];
      currentChars = 0;
    }
    current.push(line);
    currentChars += line.length + "<br>".length;
  }
  if (current.length > 0) {
    chunks.push(current.join("<br>"));
  }
  return chunks;
}

module.exports = { splitSystemMessage };
