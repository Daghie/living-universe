"use strict";

// #528 diagnostic switch: leave the NPC station build and invention filters out of
// facilityManager GetFacilities.
//
// Stock 261115.2 sends each NPC station's manufacturing and invention categories and groups
// (services/industry/npcStationIndustryFilters.js), and the client builds a blueprint filter
// per station from them. The owner's client freezes on the first Industry window open while
// every Industry call is answered fast, so the suspect is that client-side build. With this
// switch on, the reply carries empty category and group lists and nothing else changes; an
// A/B login with and without it shows whether the filters are the cause.
//
// Test and diagnosis only, off by default. The server still applies the station filter when a
// job is installed (industryRestrictions.js), so a blueprint the station does not accept is
// refused at install instead of being greyed out in the window.

const KEY = "industryDiagnosticOmitNpcStationFilters";

const schema = [
  {
    domain: "xeve",
    section: "xEve",
    key: KEY,
    defaultValue: false,
    envVar: "EVEJS_INDUSTRY_DIAGNOSTIC_OMIT_NPC_STATION_FILTERS",
    envType: "boolean",
    description: [
      "Diagnostic only (#528). Leaves the NPC station build and invention categories and groups out of the Industry window's facility list.",
      "Use it for one A/B login to see whether those filters cause the client freeze on the first Industry window open; restart the client after changing it.",
      "Installing a job still checks the station filter, so a blueprint the station does not accept is refused at install. Keep it off for play.",
    ],
    validValues: "true or false.",
  },
];

function npcStationFiltersOmitted(config = {}) {
  return Boolean(config && config[KEY] === true);
}

module.exports = { KEY, schema, npcStationFiltersOmitted };
