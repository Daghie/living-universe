"use strict";

const patrol = require("./police");
module.exports = {
  ...patrol,
  key: "escort", planOrder: 32, emitOrder: 42,
  planShips: () => 0,
  assignment: "escort_reserve", roamingAssignment: null,
  roams: false, roamingSide: null,
};
