"use strict";

function bounded(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
}

function createStallCpuProfile({ directory, durationMs = 10_000, limit = 3,
  startSession = require("../utils/cpuProfileSession").startCpuProfileSession,
  writeProfile = require("../utils/cpuProfileSession").writeCpuProfile,
  info = () => {}, warn = () => {} }) {
  const path = require("node:path");
  let captures = 0, active = null, closing = false;
  const boot = `${Date.now()}-${process.pid}`;
  const announce = (fn, message) => { try { fn(message); } catch (_) { /* diagnostic only */ } };
  async function stopCapture(capture) {
    if (capture.stopping) return capture.stopping;
    capture.stopping = (async () => {
      clearTimeout(capture.timer);
      const session = await capture.ready;
      if (!session) return;
      const profile = await session.stop();
      // Not on the simulation's stack; disk writes never wait on the main thread.
      const file = path.join(directory, `kill-stall-${boot}-${capture.sequence}.cpuprofile`);
      await writeProfile(file, profile);
      announce(info, `[KillProfile] CPU profile: ${file}`);
    })().catch(error => announce(warn, `[KillProfile] CPU capture failed: ${error.message}`))
      .finally(() => { if (active === capture) active = null; });
    return capture.stopping;
  }
  return {
    trigger(tickID, kills) {
      if (closing || active || captures >= limit || kills < 1) return false;
      const capture = { sequence: captures + 1, timer: null, stopping: null, ready: null };
      active = capture;
      // Reserve the per-boot attempt before awaiting inspector. A broken
      // inspector cannot cause an unbounded retry on every combat tick.
      captures++;
      capture.ready = Promise.resolve().then(startSession).then(session => {
        if (!session) {
          announce(warn, "[KillProfile] CPU capture skipped: another diagnostic owns the V8 profiler");
          if (active === capture) active = null;
          return null;
        }
        announce(info, `[KillProfile] CPU capture ${capture.sequence}/${limit} started after tick=${tickID} kills=${kills}`);
        if (!closing) {
          capture.timer = setTimeout(() => { void stopCapture(capture); }, durationMs);
          capture.timer.unref();
        }
        return session;
      }).catch(error => {
        announce(warn, `[KillProfile] CPU capture failed: ${error.message}`);
        if (active === capture) active = null;
        return null;
      });
      return true;
    },
    async shutdown() {
      closing = true;
      if (active) await stopCapture(active);
    },
    status: () => ({ captures, limit, active: Boolean(active), closing }),
  };
}

module.exports = { bounded, createStallCpuProfile };
