"use strict";
if (!process.env.EVEJS_VERIFY_ROOT) throw Error("Run this through verify-isolated.js; it writes disposable fixtures.");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
require("./helpers/stationTradingAcceptance").qualify(marketDaemonClient.call.bind(marketDaemonClient))
  .then(report => { console.log(JSON.stringify(report)); process.exit(0); }, error => { console.error(error); process.exit(1); });
