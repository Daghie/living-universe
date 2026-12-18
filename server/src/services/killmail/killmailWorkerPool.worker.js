"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { prepareKillmailRecord } = require("./killmailPreparationTasks");
const workerMemoryProbe = require("../../utils/workerMemoryProbe");

workerMemoryProbe.attachReporter(workerData && workerData.memoryProbeSlab);

parentPort.on("message", (message) => {
  if (!message || message.type !== "prepare-killmail") {
    return;
  }

  try {
    const result = prepareKillmailRecord(message.record, message.options);
    parentPort.postMessage({
      type: "result",
      taskId: message.taskId,
      result,
    });
  } catch (error) {
    parentPort.postMessage({
      type: "error",
      taskId: message.taskId,
      error: error && error.message ? error.message : String(error),
    });
  }
});
