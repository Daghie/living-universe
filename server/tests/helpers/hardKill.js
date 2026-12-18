"use strict";

// Crash-recovery workers print a boundary marker and then kill themselves
// inside a SQLite transaction. POSIX reports that as signal SIGKILL. Windows
// has no signals: process.kill terminates the process with exit status 1 and
// spawnSync reports no signal. There the marker must be followed by nothing but
// the worker's EVIDENCE lines, with an empty stderr: a worker that threw after
// the marker would leave a stack behind it.
function stoppedByHardKill(result, marker) {
  const stdout = String(result && result.stdout || "");
  if (result.signal === "SIGKILL") return stdout.includes(marker);
  const lines = stdout.trimEnd().split(/\r?\n/);
  const at = lines.findIndex(line => line.includes(marker));
  return process.platform === "win32" && result.signal === null && result.status === 1 &&
    at >= 0 && lines.slice(at + 1).every(line => /^EVIDENCE /.test(line)) &&
    !String(result.stderr || "").trim();
}

module.exports = { stoppedByHardKill };
