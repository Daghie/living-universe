"use strict";

process.env.EVEJS_GAMESTORE_OWNER_ROLE = "reader";

const http = require("node:http");
const path = require("node:path");

const {
  installProcessLifecycleLogging,
} = require("../../utils/processLifecycle");

installProcessLifecycleLogging({
  appName: "eve.js redshift edge",
  signals: [],
});

const { createEdgeProcessHost } = require(path.join(
  __dirname,
  "../edgeProcessHost",
));
const { AUTHORITY_NAME } = require(path.join(__dirname, "redshiftEdgeRuntime"));
const { createRedshiftEdgeRouter } = require(path.join(
  __dirname,
  "redshiftEdgeRequests",
));

const hostName = String(process.env.EVEJS_REDSHIFT_EDGE_HOST || "127.0.0.1").trim();
const configuredPort = Number(process.env.EVEJS_REDSHIFT_EDGE_PORT);
const port = Number.isInteger(configuredPort) && configuredPort >= 0 && configuredPort <= 65_535
  ? configuredPort
  : 26_400;
let server = null;
let address = null;
let requestOwner = null;

// The routing, the same-origin guard and the request counters all live in
// `redshiftEdgeRequests`, which requires no process to exercise. `requestOwner`
// is passed as a resolver because it is only known once the host starts us.
const router = createRedshiftEdgeRouter({
  requestOwner: () => requestOwner,
});

function startServer() {
  server = http.createServer((req, res) => {
    void router.handleRequest(req, res);
  });
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server = null;
      reject(error);
    };
    server.once("error", onError);
    server.listen(port, hostName, () => {
      server.off("error", onError);
      const bound = server.address();
      address = Object.freeze({
        host: hostName,
        port: Number(bound && bound.port) || port,
      });
      resolve(address);
    });
  });
}

function stopServer() {
  const target = server;
  server = null;
  address = null;
  if (!target) return Promise.resolve();
  return new Promise((resolve) => target.close(() => resolve()));
}

const edgeHost = createEdgeProcessHost({
  authorityName: AUTHORITY_NAME,
  handleCommand(command) {
    if (command === "status") {
      return {
        address,
        pid: process.pid,
        ...router.counters(),
      };
    }
    const error = new Error(`Unknown redshift edge command: ${command}`);
    error.code = "REDSHIFT_EDGE_COMMAND_UNKNOWN";
    throw error;
  },
  onShutdown: stopServer,
  async onStart(context) {
    requestOwner = context.request;
    await startServer();
  },
});

void edgeHost.ready.catch(() => null);
