"use strict";
module.exports = {
  id: "stationCollection", order: 16, requires: ["stationCollection"],
  run({ port, livingState, nowMs }) { port.stationCollection.reconcile(livingState, nowMs); },
};
