"use strict";

// Crew roles, as distinct from flight families.
//
// A family says what a flight is for; a role says what one ship in it does, and
// comes from the governance loadout rather than the population plan. A mining
// wing carries miners and mining support; a convoy carries a hauler and
// escorts.
//
// The tables that used to be here are gone. They were a verbatim copy of the
// ones in livingUniversePilotDirectory.js, which is the failure mode that
// copies have: the third table beside them was missing `mining_support` and
// nothing said so. Roles are declared once, in
// governance/roleTaxonomy.js, and this file is the flight-family registry's
// view of that declaration.

const path = require("path");

const roleTaxonomy = require(path.join(__dirname, "../../governance/roleTaxonomy"));

// Roles that shoot back: they hold a hostility posture and are picked first as
// a flight's combat representative. Derived, so adding an armed role is one
// edit in the taxonomy rather than one here and one there.
const ARMED_RESPONDER_ROLES = Object.freeze(
  new Set(roleTaxonomy.listArmedResponderRoles()),
);

function buildCapabilities(role) {
  return roleTaxonomy.getRoleCapabilities(role);
}

function getShipDisplaySuffix(role) {
  return roleTaxonomy.getShipDisplaySuffix(role);
}

function isArmedResponder(role) {
  return roleTaxonomy.isArmedResponder(role);
}

module.exports = {
  ARMED_RESPONDER_ROLES,
  buildCapabilities,
  getShipDisplaySuffix,
  isArmedResponder,
};
