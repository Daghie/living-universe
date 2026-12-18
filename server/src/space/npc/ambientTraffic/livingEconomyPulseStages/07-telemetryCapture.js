"use strict";

// A telemetry sample of the economy, taken cooperatively so a big world does not
// spend the whole work budget here.

module.exports = {
  id: "telemetryCapture",
  order: 70,
  requires: ["telemetry", "runtimeState"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, livingState, workBudget }) {
    return port.telemetry.maybeCaptureCooperative(
      port.runtimeState, livingState, pass.get("stockMap"), nowMs, workBudget,
    );
  },
};
