"use strict";

// The build a release serves. Everything is stamped with the pinned client build
// (network/protocolProfile.js): the handshake, the client records, and the tables generated
// from the SDE, the extracted client and the overrides. RELEASE_SDE_BUILD names the SDE those
// tables come from, which is always the pinned build: CCP does not publish an SDE for every
// client build, so the release then downloads CCP's newest archive (SDE_ARCHIVE_BUILD) and
// extracts it as the pinned build's SDE (tools/DatabaseCreator/validate-sde-directory.js).
// tools/ClientUpdate/pins.json moves these numbers.
const { CLIENT_COMPATIBILITY_PROFILE } = require("../network/protocolProfile");

const RELEASE_CLIENT_BUILD = CLIENT_COMPATIBILITY_PROFILE.clientBuild;
const RELEASE_SDE_BUILD = RELEASE_CLIENT_BUILD;
const SDE_ARCHIVE_BUILD = 3720952;

module.exports = { RELEASE_CLIENT_BUILD, RELEASE_SDE_BUILD, SDE_ARCHIVE_BUILD };
