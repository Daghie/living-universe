"use strict";

// MON-F5: a too-large bridge POST body used to destroy the socket, so the 400 was written to a dead
// connection and the panel reported "nothing is listening ... stopped without cleaning up".
// Now the server answers 413 with the real reason, and the bridge keeps a reset apart from a dead port.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const monitorTesting = require("../src/_secondary/luMonitor/server").__testing;

const TOKEN = "e".repeat(64);

function post(port, body) {
  return new Promise((resolve) => {
    const request = http.request({
      host: "127.0.0.1", port, path: "/features", method: "POST", timeout: 5000,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", (error) => resolve({ failed: error.code || error.message }));
    request.on("timeout", () => request.destroy(new Error("timed out")));
    request.end(body);
  });
}

test("MON-F5: an oversize POST body gets an answer that names the size, not a dead socket", async () => {
  monitorTesting.setBridgeTokenForTest(TOKEN);
  const server = http.createServer((request, response) => {
    monitorTesting.handleRequest({}, request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const answer = await post(server.address().port, JSON.stringify({ pad: "x".repeat(64 * 1024) }));
    assert.equal(answer.failed, undefined, `the client must get an HTTP answer, got ${answer.failed}`);
    assert.equal(answer.status, 413);
    assert.match(answer.text, /too large/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
