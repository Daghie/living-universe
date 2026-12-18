"use strict";

// Server modules log through console.*. A process that speaks JSON over stdout
// must keep those lines out of its protocol stream.
function silenceConsole() {
  const quiet = () => {};
  console.log = quiet;
  console.info = quiet;
  console.warn = quiet;
  console.error = quiet;
  console.debug = quiet;
}

module.exports = { silenceConsole };
