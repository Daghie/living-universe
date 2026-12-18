"use strict";

const patrol = require("./police");
module.exports = {
  ...patrol,
  key: "defence", planOrder: 31, emitOrder: 41,
  planShips: () => 0,
  assignment: "defence_reserve", roamingAssignment: null,
  roams: false, roamingSide: null,
};
