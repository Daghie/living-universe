"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs/promises"), path = require("node:path");

void (async () => {
  try {
    await fs.mkdir(path.dirname(workerData.file), { recursive: true });
    await fs.writeFile(workerData.file, JSON.stringify(workerData.profile), { flag: "wx" });
  } catch (error) { parentPort.postMessage({ error: error.message }); }
})();
