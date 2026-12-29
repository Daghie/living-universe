"use strict";

// Living Universe add-on on stock dockSession. A failure here never fails the dock.
const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));

function handleFamilyEstateDocked(session, dockable) {
  try {
    const familyEstatePrologueRuntime = require("./familyEstatePrologueRuntime");
    familyEstatePrologueRuntime.handleSessionDocked(session, dockable, {
      nowMs: Date.now(),
    });
  } catch (error) {
    log.warn(
      `[SpaceTransition] Family estate prologue docking hook failed: ${error.message}`,
    );
  }
}

module.exports = { handleFamilyEstateDocked };
